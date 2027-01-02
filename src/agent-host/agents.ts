// Agent supervision: detection, lazy start, one process per agent, idle stop, crash counting,
// sign-in state and the AgentStatus every port sees. A harness's detection, installs and updates
// are shared by its agents: its default agent and those added with folders of their own.

import { lstat, mkdir, realpath, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { supportsDiskDiscovery } from './session-import/config-dirs'
import type {
  AgentAccount,
  AgentAuthMethod,
  AgentDetails,
  AgentInstallMethod,
  AgentProviderAction,
  AgentStatus,
  AgentTask,
  AgentUpdate,
  AgyFolderProbe,
  AgyIsolationInfo,
  AutoCompactChange,
  AutoCompactSettings,
  ClaudeSettingChange,
  ClaudeSettings,
  CodebuddySettings,
  CodebuddySiteChange,
  InstallOffer,
  InstalledCli,
  McpStatus,
  OptionsRefresh,
  PlanLimit,
  ResetSpendCode,
  VersionMoveReason,
} from '@shared/agent-host'
import { hasCodebuddyPlanPrefix } from './vendor-usage/codebuddy'
import { GROK_CACHED_SIGN_IN } from './vendor-usage/grok'
import { inspectKiroTokenState, type KiroTokenState } from './vendor-usage/kiro'
import { cursorPoolOf } from './vendor-usage/cursor'
import { codexFatalRuntimeStderr } from './codex/fatal-stderr'
import {
  isExhaustedPlanLimit,
  isIncludedPlanLimit,
  pruneStaleCodexSpendLimits,
} from './codex/account'
import {
  configuredClaudeGateway,
  readCodexGateway,
  type ConfiguredGateway,
} from './agent-gateway/config'
import { carryOf, type McpCarry } from '@shared/mcp-insight'
import { limitsForModel } from '@shared/plan-limits'
import { agySupportsLazyMcp, type ToolListing } from './tool-gateway'
import {
  ANTIGRAVITY_PLAN_SIGN_INS,
  antigravityLimitsExpectMultipleModels,
  antigravityLimitsRead,
  pruneFabricatedAntigravityLimits,
} from './vendor-usage/antigravity'
import { agyVersionSupportsFork, agyVersionSupportsForkAtMessage } from './acp/agy-fork'
import {
  GEMINI_UNVERIFIED_OAUTH_INITIALIZE_MS,
  geminiOAuthAuthError,
  inspectGeminiSavedAuth,
  isGeminiOAuthPromptStderr,
} from './acp/gemini-auth'
import {
  hasEmptyAgyModelTable,
  isAgyPoisonedModelError,
  isSuspiciousAgyModelShrink,
  validAgyModelChoices,
} from './acp/agy-model'
import {
  isKiroCollapsedModelList,
  kiroModelChoices,
  waitForKiroModelRefresh,
} from './acp/kiro-models'
import { savedGoogleSignIn } from './antigravity-sign-in'
import { AntigravityLoginManager } from './antigravity-login'
import {
  AGY_FILE_TOKEN_ENV,
  AGY_ISOLATION_MIN_VERSION,
  antigravityUsageProbeHome,
  isAgyTransientNetworkError,
  probeAntigravityFolder,
  readAgyHomeTokenSummary,
  removeAgyLocalSignIn,
  sanitizeAgyIsolatedEnv,
  stripAgyFileTokenEnv,
  supportsAgyIsolation,
} from './antigravity-token'
import { ensureSharedAgyConfig } from '@shared/antigravity-config-link'
import { signsInWithKeyOnly } from '@shared/agents'
import { takesAutoCompact } from '@shared/auto-compact'
import { effectiveToolLoopAbortCap } from '@shared/tool-loop-guard'
import type { AgentProcess } from '@shared/host-control'
import { isHarnessInstalled } from '@shared/harness-install-state'
import { offersTerminalFollow } from '@shared/kettu-builtin'
import {
  agentColor,
  piPermissionModesEnabled,
  type AddedAgent,
  type HostSettings,
} from '@shared/settings'
import { harnessOf, type AgentId, type ConfigOption, type HarnessId } from '@shared/thread'
import { DELEGATED_SIGN_IN } from './acp/sign-in'
import { checkedHidden } from './acp/hidden-sessions'
import {
  installAdapter,
  NPM_INSTALL_ARGS,
  OMIT_CLI_ARG,
  programFailure,
  readInstallFiles,
  removeInstall,
  removeStaleInstalls,
  removeTree,
  listInstalled,
  runNpm,
  runProgram,
} from './adapter-install'
import {
  CLI_VERSION_SOURCES,
  configLocations,
  mcpLocation,
  readAgentDetails,
  readCliVersion,
} from './agent-details'
import type { AgentRun, ExitInfo, SpawnedAgent } from './agent-process'
import { decideUpdate, fetchBrewLatest, fetchLatest, fetchProgramLatest } from './agent-updates'
import {
  installArchive,
  listArchiveInstalls,
  programPath,
  removeStaleArchives,
} from './archive-install'
import { checkApiKey, clearCodebuddyKey, writeCodebuddyKey, type ApiKeyInput } from './api-key'
import {
  clearApiKey as clearDshKey,
  hashDshCredentials,
  readAccountToken as readDshAccountToken,
  readApiKey as readDshKey,
  readProvider as readDshProvider,
  routeAccount,
  writeApiKey as writeDshKey,
} from './dsh/credentials'
import { dshDetailsContext } from './dsh/plugins'
import { clearGlmKey, glmCredentialsFile, writeGlmKey } from './glm/credentials'
import { forgetKeychainRefusal } from './vendor-usage/cursor'
import { hasModelOption } from './agent-options'
import {
  ZCODE_PERSONAL_PROVIDER_CONFIG_VAR,
  applyZCodeEnvCompat,
  zcodeProviderConfigFile,
} from './zcode/credentials'
import { zcodeAuthMethods } from './zcode/auth'
import { supportsZCodeMcp } from './zcode/mcp-config'
import { PI_SIGN_IN_METHOD } from './pi/connection'
import { readAccountBalance, type AccountBalance } from './dsh/balance'
import { fingerprintClaudeUserConfig } from './claude/config-fingerprint'
import { fileState } from './chosen-program'
import { claudeAuthMethods } from './claude/connection'
import { allowsBypassPermissions } from './claude/config'
import { claudeUpdateChannel, type ClaudeUpdateChannel } from './agents/claude-code'
import {
  readClaudeDefaultMode,
  readClaudeSettings,
  writeClaudeSetting,
  type ListedModel,
} from './claude/user-settings'
import { defaultMode as harnessDefaultMode, isRanked } from './started-mode'
import {
  cancelOpenCodeAccounts,
  clearUnverifiableSignInRequired,
  prepareSlotForRemoval,
  releaseSlotRemoval,
  shouldRestartIdleSlotAfterSignIn,
  trackAccountRefresh,
} from './agent-manager/prepare-remove'
import { clearCodebuddyLocalCredentials } from './codebuddy/credentials'
import { readCodebuddySite, shellOverrides, writeCodebuddySite } from './codebuddy/user-settings'
import { readAutoCompact, writeAutoCompact, type CompactPlace } from './auto-compact/settings'
import { readAutoCompactPolicy, type AutoCompactPolicy } from './auto-compact/effective-window'
import { readCodexDefaultMode, resolveCodexHome, withCodexOriginator } from './codex/originator'
import type { CodexRequest } from './codex/rpc'
import { holderText, threadHolder } from './codex/thread-holder'
import { takesSkills } from './marketplace/skill-tools'
import {
  brewCaskOf,
  installedFolder,
  installMethodOf,
  otherManagerOf,
  installPlans,
  isAppManagedBinaryPath,
  packageGlobalInstallOf,
  printedFailure,
  selfUpdatePlan,
  uninstallPlan,
  updatePlan,
  type ArchiveEntry,
  type InstallPlan,
  type ProgramVersionCheck,
  type UpdatePlan,
} from './binary-install'
import {
  binaryProgramOf,
  carriesAgents,
  detectAgent,
  displayCommand,
  EXTENSIONS_FOLDER,
  folderEnvOf,
  hasBuild,
  modelCatalogScopeOf,
  noVersion,
  programRange,
  type CommandWords,
  type Detection,
  userProgramFound,
  type AgentDefinition,
  type LaunchSpec,
  type ModelCatalogScope,
} from './catalog'
import { hasClaudeOAuthToken, OAUTH_ACCOUNT_LABEL, readClaudeSettingsDir } from './claude/reports'
import {
  AgentRequestError,
  type AgentConnection,
  type AgentInit,
  type AuthMethodInfo,
  type ConnectionHooks,
} from './connection'
import { isDesktopAppBinary } from './desktop-app-binary'
import type { AgentDriver } from './driver'
import { driverOf, preferredProtocol, protocolFor } from './drivers'
import { isDownloadError } from './download-failure'
import { HostError, invalidParams } from './errors'
import {
  commandLookup,
  findCommand,
  folderLists,
  getEnv,
  isExecutableFile,
  needsShell,
  type Env,
  type ListFolder,
} from './find-command'
import {
  fetchManifest,
  inNpmRange,
  isBroken,
  MANIFEST_KEYS,
  parseManifest,
  ruleFor,
  usable,
  verifyManifest,
  type HarnessManifest,
  type HarnessRule,
} from './harness-manifest'
import {
  acceptsVersion,
  BUNDLED,
  bundledRelease,
  installsOwn,
  listedRelease,
  minimumOf,
  targetRelease,
  type BundledVersions,
  type TargetRelease,
  type VersionChoice,
} from './harness-versions'
import { HostedRun, type HostedRunHooks } from './hosted-run'
import { currentLocale, t } from './i18n'
import { RefusedLightModels } from './light-refusals'
import { installOffer, npmConfigKeys, parseNpmConfig, type NpmConfig } from './install-offer'
import { CliVersions, type CliProbeOptions, type CliVersion } from './installed-cli'
import { installManifestBinary, manifestUpdateCommand } from './manifest-binary-update'
import {
  mergeOpenCodeProvider,
  openCodeAccountsBlocked,
  openCodeAccountSignal,
  openCodeClientFor,
  openCodeExecutable,
  openCodeInUse,
  openCodeUpdateTarget,
  stopOpenCodeAccounts,
  waitForOpenCodeRelease,
  waitForOpenCodeUnlock,
} from './agent-manager/opencode'
import type { OpenCodeClient } from './opencode/client'
import { fingerprintOpenCodeUserConfig } from './opencode/config-fingerprint'
import { OpenCodeFolders } from './opencode/folders'
import type { OpenCodeSessions } from './model-requests/opencode'
import { readProviderUsage } from './opencode/provider-usage'
import { pathKey } from './paths'
import { claudeJsonPath, readClaudeProfile } from './plan-tier'
import { programEnv, withPluginEnv } from './plugin-runtime/program-env'
import { keptTree, ProgramKeeper } from './plugin-runtime/program-keeper'
import { QUIT_REASON, type ToolOptions } from './process-tree'
import { HostNetwork } from './network'
import { isTransientOrProxyNetworkError } from './proxy-health'
import { isAgentAffectedByProxyOutage } from '@shared/proxy-health'
import { shellKindForPath } from '@shared/windows-shell'
import { startFailure } from './failure-output'
import { formatCommand, formatCommandForShell, type CommandLine, type ShellKind } from './quote'
import {
  fetchRegistry,
  followsRegistry,
  listingEntries,
  parseRegistry,
  type RegistryAgents,
} from './registry'
import { allowedLimit, coverWithExtraUsage, endExtraUsage, planWindow } from './session-updates'
import type { NodeProbe } from './shell-env'
import { because } from './spawn-counts'
import {
  isSpawnRetryAbortedError,
  sleepWithAbort,
  SpawnRetryAbortedError,
  transientSpawnBusyCode,
  transientSpawnBusyFailureCode,
} from './spawn-retry'
import type {
  AgentsFile,
  AgentUpdatesFile,
  HarnessManifestFile,
  RegistryListingFile,
} from './storage'
import { readUvxVersion, uvxFetchArgs, writeUvxVersion } from './uvx-install'
import { compareVersions, versionAtLeast } from './versions'
import { resolveWindowsNvmProxyTarget } from './windows-nvm-proxy'
import {
  Harness,
  Slot,
  type CodexLocalSyncOptions,
  type CodexLocalSyncResult,
  type UpdateCheck,
  InstallCancelled,
  exitText,
  runningVersion,
  describeExit,
  sameVersion,
  updateJson,
  type Move,
  rememberedJson,
  signInCommandsIn,
  runsPerSession,
  rememberedCapabilities,
  unavailable,
  rememberedEntry,
  updateEntry,
} from './agent-manager/slot'
import { detectExternal, externalEnv, externalSlot } from './agent-manager/external'
import { startSpec } from './agent-manager/start-check'
import {
  type AgentTimings,
  type AgentSessionHooks,
  type AgentManagerDeps,
  AGENT_TIMINGS,
  type AgentRuntime,
  type LaunchOutput,
  type LaunchedAgent,
  type RunningConfig,
  type CachedAgentUsageSnapshot,
} from './agent-manager/deps'
import {
  registeredByDefault,
  shimTarget,
  outsideProject,
  withProject,
  manualUpdate,
  programBroken,
  type ProgramRoute,
  symlinkGlobalRoute,
  isLocalNpmWrapper,
  unhashed,
  isLegacyClaudeLocalPath,
  isNodeBinary,
  sameCommandPath,
  isNodeScriptArg,
  programOf,
  sameStringList,
  sameStringRecord,
  sameUpdate,
} from './agent-manager/program'
import { movedScriptFolders, ScriptRegions } from './agent-manager/script-install'
import {
  stripZCodeProxyEnv,
  throughGateway,
  claudeWithoutSubscription,
  codexWithoutChatGptAuth,
  accountKey,
  accountSnapshot,
  accountIdentityChanged,
  accountModelsMayHaveChanged,
} from './agent-manager/accounts'
import {
  IDLE_ANTIGRAVITY_STALE_MS,
  settledWithin,
  REMOVAL_WAIT_MS,
  SIGN_IN_CHECK_MS,
} from './agent-manager/timings'
import {
  agentError,
  agentGone,
  agyLocalLogoutError,
  agyRemoteLogoutError,
  handsOverPage,
} from './agent-manager/errors'
import { UsageLimits } from './agent-manager/limits'
import { mergeObserved } from './agent-manager/observed-limits'
import { agentStatusBroadcastKey } from './agent-manager/status-dedup'
import {
  accountMoved,
  limitsPending,
  processMoved,
  restoreLimitsOwner,
  runsOnOldAccount,
  settleLimitsOwner,
} from './agent-manager/limits-owner'
import {
  activeSessionCount,
  busySessionCount,
  hiddenSessionCount,
  liveSessionCount,
  trackHiddenSession,
} from './agent-manager/hidden-activity'
import {
  isAccountIdentitySwitch,
  syncGlmSignIn,
  syncZCodeSignIn,
  withOperationTimeout,
  type LocalKeySignInHost,
} from './agent-manager/auth-refresh'
import {
  readClaudeAuthStatusOnce,
  syncClaudeConfiguredAccount as syncClaudeConfiguredAccountHelper,
  type ClaudeAuthSyncHost,
  type ClaudeConfiguredSyncOptions,
  type ClaudeConfiguredSyncResult,
} from './agent-manager/claude-auth-sync'
import {
  openCodeConnectedAccountsKey,
  refreshCodebuddyAccount,
  syncCodebuddyLocalCredentials as syncCodebuddyLocalCredentialsHelper,
  type CodebuddyLocalSyncResult,
  type CodebuddySyncHost,
} from './agent-manager/harness-auth-sync'
import { ConfigWatch } from './agent-manager/config-watch'
import { limitsUnderWay } from './agent-manager/read-turns'
import {
  applyCodexLaunchState,
  captureCodexLaunchState,
  reconcileCodexAfterLogout,
  recordCodexRuntimeAuth as recordCodexRuntimeAuthHelper,
  syncCodexBeforeAccountRefresh,
  syncCodexLocalAccount as syncCodexLocalAccountHelper,
  type CodexAuthSyncHost,
} from './agent-manager/codex-auth-sync'
import { optionsFreshnessOf, type OptionsFreshnessCheck } from './agent-manager/options-freshness'

export class AgentManager {
  /** By the harness's id, and by its agent's for one a plugin added. */
  private readonly harnesses = new Map<AgentId, Harness>()
  private readonly slots = new Map<AgentId, Slot>()
  /** Processes their stop did not end, kept listed and reaped at quit until they exit. */
  private readonly givenUp = new Map<AgentRun, Slot>()
  private readonly accountServers = new Map<SpawnedAgent, Slot>()
  private readonly accountAbort = new AbortController()
  private readonly timings: AgentTimings
  private detected: Promise<void> | null = null
  /** The sign-in commands each agent's last status named. */
  private readonly signInCommandsOf = new Map<AgentId, string[]>()
  private lastAuthCommands = '[]'
  private updateCheck: Promise<UpdateCheck> | null = null
  private updateCheckAll = false
  private updateAbort: AbortController | null = null
  private updateTimer: ReturnType<typeof setTimeout> | null = null
  private updateChecksScheduled = false
  private registryReadsScheduled = false
  /** The Registry read the timer started, which turning the checks off stops. */
  private scheduledRead: AbortController | null = null
  /** The user checked by hand since the checks were turned off, so what that found shows. */
  private checkedByHand = false
  private registryTimer: ReturnType<typeof setTimeout> | null = null
  /** The Registry's listing as last read, live or from disk; null until one is. */
  private listing: RegistryAgents | null = null
  private listingRead: Promise<string | null> | null = null
  private listingReadAt: number | null = null
  private readonly bundled: BundledVersions
  /** The manifest this build bundles, once verified; null when it bundles none. */
  private readonly bundledManifest: HarnessManifest | null
  /** The manifest as last read from the download service, live or from disk; null until one is. */
  private readManifest: HarnessManifest | null = null
  private manifestReadAt: number | null = null
  private limitsTimer: ReturnType<typeof setInterval> | null = null
  /** 待在微任务中补刷配额的 Antigravity 目录映射，记录是否需在空闲后主动跟进刷新。 */
  private readonly deferredLimitsHomes = new Map<
    string,
    { triggerFresh: boolean; becameIdle: boolean }
  >()
  private stopped = false
  private readonly cliVersions: CliVersions
  private readonly agyLogin = new AntigravityLoginManager()
  /** The update command for each harness's user program, and what it was worked out for. */
  private readonly cliCommands = new Map<Harness, string>()
  private readonly cliCommandKeys = new Map<Harness, string>()
  /** npm's configuration for the install window, by the keys asked, until the next redetect. */
  private readonly npmConfigs = new Map<string, Promise<NpmConfig | null>>()
  /** The way out to the internet, also for the programs that install and update agents. */
  private readonly network: HostNetwork
  private readonly scriptRegions = new ScriptRegions()
  /** What the agents of plugins started, each to end with its agent as a plugin's programs do. */
  private readonly pluginTrees: ProgramKeeper | null
  hooks: AgentSessionHooks = {
    liveSessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: () => {},
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }
  /** Small models refused to an agent's account, until it signs in again or lists its models. */
  readonly refusedLightModels = new RefusedLightModels()
  private readonly usageLimits: UsageLimits
  private readonly configWatch: ConfigWatch

  constructor(private readonly deps: AgentManagerDeps) {
    this.timings = { ...AGENT_TIMINGS, ...deps.timings }
    this.usageLimits = new UsageLimits({
      deps: this.deps,
      network: () => this.network,
      slots: this.slots,
      timings: this.timings,
      deferredLimitsHomes: this.deferredLimitsHomes,
      stopped: () => this.stopped,
      hooks: () => this.hooks,
      has: (agentId) => this.has(agentId),
      registeredSlot: (agentId) => this.registeredSlot(agentId),
      isDisabled: (agentId) => this.isDisabled(agentId),
      slot: (agentId) => this.slot(agentId),
      detectAll: () => this.detectAll(),
      ensureReady: (agentId, quotaOnly) => this.ensureReady(agentId, quotaOnly),
      programVersion: (h, spec) => this.programVersion(h, spec),
      startEnv: (slot) => this.startEnv(slot),
      driver: (slot) => this.driver(slot),
      sessionsChanged: (agentId) => this.sessionsChanged(agentId),
      stopProcess: (slot) => this.stopProcess(slot),
      setAccount: (slot, account, options) => this.setAccount(slot, account, options),
      syncClaudeConfiguredAccount: (slot, options) =>
        this.syncClaudeConfiguredAccount(slot, options),
      syncCodexLocalAccount: (slot, options) => this.syncCodexLocalAccount(slot, options),
      readClaudeAuthStatus: (slot, options) => this.readClaudeAuthStatus(slot, options),
      isOfficialDisabled: (agentId) => this.isOfficialDisabled(agentId),
      resetCodexCreditsTracking: (slot) => this.resetCodexCreditsTracking(slot),
      syncCodexExhaustionReset: (slot) => this.syncCodexExhaustionReset(slot),
      resetCursorExtraUsage: (slot) => this.resetCursorExtraUsage(slot),
      afterOpenings: (slot) => this.afterOpenings(slot),
      scheduleOptionsRefresh: (slot) => this.scheduleOptionsRefresh(slot),
      readOptions: (agentId, folder) => this.readOptions(agentId, folder),
      readInHiddenSession: (...args) => this.readInHiddenSession(...args),
      openCodeHome: (env) => this.configWatch.openCodeHome(env),
      openCodeEnv: (slot) => this.configWatch.openCodeEnv(slot),
      refreshProviders: (slot, force) => this.refreshProviders(slot, force),
      refreshBalance: (slot, force) => this.refreshBalance(slot, force),
      isProxyUnreachable: (agentId) => this.isProxyUnreachable(agentId),
      noteNetworkError: (agentId, error) => this.noteNetworkError(agentId, error),
      checkProxyUnreachable: (agentId, error) => this.checkProxyUnreachable(agentId, error),
      guardAuthFlip: (slot, apply, options) => this.guardAuthFlip(slot, apply, options),
      authRequired: (agentId, options) => this.authRequired(agentId, options),
      signedIn: (agentId, options) => this.signedIn(agentId, options),
      binaryProgram: (slot) => this.binaryProgram(slot),
      display: (slot) => this.display(slot),
      chosenFolder: (slot) => this.chosenFolder(slot),
      ownHome: (slot) => this.ownHome(slot),
      configFolder: (agentId) => this.configFolder(agentId),
      emit: (slot) => this.emit(slot),
    })
    this.configWatch = new ConfigWatch({
      deps: this.deps,
      slots: this.slots,
      timings: this.timings,
      stopped: () => this.stopped,
      hooks: () => this.hooks,
      usageLimits: this.usageLimits,
      has: (agentId) => this.has(agentId),
      isDisabled: (agentId) => this.isDisabled(agentId),
      detectAll: () => this.detectAll(),
      ensureReady: (agentId) => this.ensureReady(agentId),
      startEnv: (slot) => this.startEnv(slot),
      sessionsChanged: (agentId) => this.sessionsChanged(agentId),
      stopProcess: (slot) => this.stopProcess(slot),
      isOfficialDisabled: (agentId) => this.isOfficialDisabled(agentId),
      readOptions: (agentId, folder) => this.readOptions(agentId, folder),
      readFirstOptions: (agentId, force) => this.readFirstOptions(agentId, force),
      detect: (h) => this.detect(h),
      afterOpenings: (slot) => this.afterOpenings(slot),
      refreshProviders: (slot, force) => this.refreshProviders(slot, force),
      refreshBalance: (slot, force) => this.refreshBalance(slot, force),
      dshFolder: (slot) => this.dshFolder(slot),
      readGlmSignIn: (slot) => this.readGlmSignIn(slot),
      chosenFolder: (slot) => this.chosenFolder(slot),
      codexHome: (slot, env) => this.codexHome(slot, env),
      claudeHome: (env) => this.claudeHome(env),
      syncCodexLocalAccount: (slot, options) => this.syncCodexLocalAccount(slot, options),
      syncClaudeConfiguredAccount: (slot, options) =>
        this.syncClaudeConfiguredAccount(slot, options),
      readClaudeAuthStatus: (slot, options) => this.readClaudeAuthStatus(slot, options),
      readZCodeSignIn: (slot) => this.readZCodeSignIn(slot),
      syncCodebuddyLocalCredentials: (slot) => this.syncCodebuddyLocalCredentials(slot),
      emit: (slot) => this.emit(slot),
    })
    this.pluginTrees = deps.trees
      ? new ProgramKeeper({
          platform: deps.platform,
          control: deps.trees.control,
          log: (level, message) => deps.diagnostics.log(level, message),
        })
      : null
    this.network = deps.network ?? new HostNetwork({ env: deps.env, platform: deps.platform })
    this.bundled = deps.bundled ?? BUNDLED
    const bundledManifest = this.bundled.manifest
      ? verifyManifest(this.bundled.manifest, 0, this.manifestKeys)
      : null
    if (bundledManifest && !bundledManifest.ok) {
      deps.diagnostics.log(
        'warn',
        `The bundled harness manifest is not used: ${bundledManifest.reason}`,
      )
    }
    this.bundledManifest = bundledManifest?.ok ? bundledManifest.manifest : null
    this.cliVersions =
      deps.cliVersions ??
      new CliVersions({
        platform: deps.platform,
        ...(deps.isDesktopApp ? { isDesktopApp: deps.isDesktopApp } : {}),
      })
    for (const def of deps.catalog) {
      const h = new Harness(def)
      this.harnesses.set(def.id, h)
      this.slots.set(def.id, new Slot(def.id, h, null))
    }
    this.syncAgents(deps.settings().addedAgents, deps.settings().agents)
  }

  has(agentId: AgentId): boolean {
    const slot = this.slots.get(agentId)
    if (!slot) return false
    if (slot.added || slot.def.plugin || slot.def.external) return true
    return registeredByDefault(slot.def.id, this.deps.settings().agents)
  }

  private registeredSlot(agentId: AgentId): Slot {
    if (!this.has(agentId)) throw agentGone(agentId)
    return this.slot(agentId)
  }

  /** Whether the user turned the agent off or Kettu is removing its folder: it never starts. */
  isDisabled(agentId: AgentId): boolean {
    return (
      Boolean(this.slots.get(agentId)?.removing) ||
      this.deps.settings().disabledAgents.includes(agentId)
    )
  }

  /** Stops active processes and cancels/settles refreshes before deleting an agent's folder. */
  async prepareRemove(agentId: AgentId, release = false): Promise<void> {
    const slot = this.slots.get(agentId)
    if (!slot) return
    if (release) await releaseSlotRemoval(slot)
    else await this.stopSlotForRemoval(slot)
  }

  private async stopSlotForRemoval(slot: Slot): Promise<void> {
    const waitForUnlock =
      this.deps.platform === 'win32' &&
      slot.def.id === 'opencode' &&
      openCodeInUse([slot], this.accountServers)
    await prepareSlotForRemoval(
      {
        cancelAgyLogin: (id) => this.agyLogin.cancel(id),
        stopProcess: (target) => this.stopProcess(target),
        stopAccountServers: (target) => this.stopAccountServers([target]),
        cancelAntigravityUsage: (target) => this.usageLimits.cancelAntigravityUsage(target),
      },
      slot,
    )
    if (waitForUnlock && !this.givenUpRuns(slot)) {
      await waitForOpenCodeUnlock(openCodeExecutable(slot.h), {
        signal: this.accountAbort.signal,
        inUse: () => {
          const agents = this.agentsOf(slot.h)
          return (
            openCodeInUse(agents, this.accountServers) || agents.some((s) => this.givenUpRuns(s))
          )
        },
      })
    }
  }

  /** Rejects with `agent_unavailable` while the agent is turned off. */
  assertEnabled(agentId: AgentId): void {
    if (!this.isDisabled(agentId)) return
    throw new HostError('agent_unavailable', t('agent.disabled', { agent: this.name(agentId) }), {
      agentId,
    })
  }

  /** The agent's name; a removed agent's sessions name its harness. */
  name(agentId: AgentId): string {
    return (
      this.slots.get(agentId)?.name ?? this.harnesses.get(harnessOf(agentId))?.def.name ?? agentId
    )
  }

  /** The agents of a harness, its default agent first. */
  private agentsOf(h: Harness): Slot[] {
    return [...this.slots.values()].filter((slot) => slot.h === h)
  }

  /**
   * 同步新增智能体槽位（创建新槽位、移除已删槽位），并同步默认智能体的自定义展示名。
   * 返回被移除的智能体 id，由宿主关闭其关联会话。
   */
  private syncAgents(
    added: readonly AddedAgent[],
    agents: HostSettings['agents'] = this.deps.settings().agents,
  ): AgentId[] {
    const removed: AgentId[] = []
    for (const slot of [...this.slots.values()]) {
      if (!slot.added) {
        slot.customName = agents[slot.def.id]?.name ?? null
        continue
      }
      const now = added.find((agent) => agent.id === slot.id)
      if (now) {
        slot.added = now
        continue
      }
      this.slots.delete(slot.id)
      removed.push(slot.id)
    }
    for (const agent of added) {
      if (this.slots.has(agent.id)) continue
      const h = this.harnesses.get(harnessOf(agent.id))
      // An agent of a harness this build does not have stays in the settings, unlisted.
      if (!h || !carriesAgents(h.def)) continue
      const slot = new Slot(agent.id, h, agent)
      if (h.detection) {
        slot.state = h.detection.state
        slot.detail = h.detection.state === 'available' ? null : h.detection.detail
      }
      this.slots.set(agent.id, slot)
    }
    return removed
  }

  pluginAgents(): AgentId[] {
    return [...this.slots.values()].flatMap(({ id, def }) => (def.plugin ? [id] : []))
  }

  /** Whether an agent of a plugin is there and starts as `def` says. */
  startsAs(agentId: AgentId, def: AgentDefinition): boolean {
    const now = this.slots.get(agentId)?.def
    const start = ({ launch, launchEnv }: AgentDefinition) => JSON.stringify([launch, launchEnv])
    return now !== undefined && start(now) === start(def)
  }

  /**
   * Adds an agent a plugin brings, at once, or gives the one there its new name and icon; what it
   * answers with waits until its program was looked for, which takes the user's environment.
   */
  async addPluginAgent(agentId: AgentId, def: AgentDefinition): Promise<AgentStatus> {
    const there = this.slots.get(agentId)
    if (there) {
      const renamed = JSON.stringify(there.def) !== JSON.stringify(def)
      there.h.def = def
      if (renamed) this.emit(there)
    } else {
      const h = new Harness(def, agentId)
      this.harnesses.set(agentId, h)
      this.slots.set(agentId, new Slot(agentId, h, null))
    }
    // Before the first detection it is looked for with the others; after, on its own.
    if (this.detected) {
      await this.detected
      const { h } = this.slot(agentId)
      if (!h.detection) await (h.detecting ?? this.detect(h))
    }
    return this.status(agentId)
  }

  addExternalAgent(agentId: AgentId, def: AgentDefinition): void {
    if (this.slots.has(agentId)) return
    const slot = externalSlot(agentId, def)
    this.harnesses.set(agentId, slot.h)
    this.slots.set(agentId, slot)
  }

  /** Stops an agent a plugin or an external account brought and takes it off the list. */
  async removePluginAgent(agentId: AgentId): Promise<void> {
    const slot = this.slots.get(agentId)
    if (!slot?.def.plugin && !slot?.def.external) return
    await slot.h.detecting?.catch(() => {})
    if (this.slots.get(agentId) !== slot) return
    this.slots.delete(agentId)
    this.harnesses.delete(agentId)
    await this.stopProcess(slot)
    this.deps.removed?.(agentId)
    void this.pluginTrees?.stopped(agentId)
  }

  mcpServersByName(agentId: AgentId): boolean {
    return this.slots.get(agentId)?.def.mcpServersByName ?? false
  }

  /** Whether the agent natively defers MCP tool schemas (e.g. Claude Code, Codex, Pi, agy >= 1.5.26). */
  defersMcpTools(agentId: AgentId, version?: string | null): boolean {
    const slot = this.slots.get(agentId)
    if (!slot) return false
    if (slot.def.defersMcpTools) return true
    const cached = slot.h.detection?.state === 'available' ? slot.initRecord?.version : null
    return agySupportsLazyMcp(agentId, version ?? runningVersion(slot) ?? cached)
  }

  toolGateway(agentId: AgentId, version?: string | null): boolean {
    return (
      Boolean(this.slots.get(agentId)?.def.toolGateway) && !this.defersMcpTools(agentId, version)
    )
  }

  /** How the agent carries an external MCP server's tools on each turn. */
  mcpCarry(agentId: AgentId, gated: boolean, version?: string | null): McpCarry {
    return carryOf(agentId, gated, this.defersMcpTools(agentId, version))
  }

  /** How Kettu's server lists its tools to the agent, by how its harness declares MCP tools. */
  toolListing(agentId: AgentId, version?: string | null): ToolListing {
    return this.defersMcpTools(agentId, version) ? 'all' : 'core'
  }

  /** Whether the agent's model catalog is cached agent-wide or per `(agent, folder)`. */
  modelCatalogScope(agentId: AgentId): ModelCatalogScope {
    const def = this.slots.get(agentId)?.def ?? this.harnesses.get(harnessOf(agentId))?.def
    return modelCatalogScopeOf(def)
  }

  private slot(agentId: AgentId): Slot {
    const slot = this.slots.get(agentId)
    if (!slot) throw invalidParams(t('agent.unknown', { agent: agentId }))
    return slot
  }

  /** The harness's default agent, whose folder detection, installs and updates run with. */
  private home(h: Harness): Slot {
    return this.slot(h.home)
  }

  // Detection.

  /** The first detection pass, after the environment resolves; agents.list waits for it. */
  detectAll(): Promise<void> {
    this.detected ??= (async () => {
      await this.deps.env.ready()
      await this.detectEach(this.harnesses.values())
      this.noteStartMoves()
    })()
    // The environment is asked for again, since the system's proxy may have changed since.
    return Promise.all([this.detected, this.deps.env.ready()]).then(() => {})
  }

  /** Detects several at once, which list the folders of PATH once for all of them. */
  private async detectEach(harnesses: Iterable<Harness>): Promise<void> {
    const listFolder = folderLists()
    await Promise.all(Array.from(harnesses, (h) => this.detect(h, listFolder)))
  }

  private detect(h: Harness, listFolder = folderLists()): Promise<void> {
    const run = this.runDetect(h, listFolder).finally(() => {
      if (h.detecting === run) h.detecting = null
    })
    h.detecting = run
    return run
  }

  private async runDetect(h: Harness, listFolder: ListFolder): Promise<void> {
    if (h.def.external) return detectExternal(h, this.agentsOf(h))
    const platform = this.deps.platform
    const harnessSettings = this.deps.settings().agents[h.def.id]
    const configuredBinaryPath = harnessSettings?.binaryPath ?? null
    const env = this.deps.env.agentEnv()
    const node = this.deps.env.nodeProbe()
    const lookup = commandLookup(platform, env, listFolder)
    const uninstalled = harnessSettings?.uninstalled === true
    let effective: Detection
    let installedCli: string | null = null
    let plans: InstallPlan[]
    let route: ProgramRoute = {
      method: null,
      global: null,
      brewCask: null,
      externallyManaged: false,
    }
    const installable = hasBuild(h.def, platform) ? h.def.installs : undefined
    if (uninstalled) {
      // Never probe or execute binaries for an uninstalled harness, even if a stale binaryPath
      // remains in settings.json; only compute filesystem-only install plans.
      // 展示层与状态详情统一按普通“未安装”表述，不区分曾经是否卸载过。
      effective = installable
        ? {
            state: 'not-installed',
            detail: t('agent.notInstalled', { agent: h.def.name }),
            reason: { kind: 'not-installed' },
          }
        : noVersion(h.def)
      plans = installable
        ? await installPlans(installable, {
            ...lookup,
            archive: this.archiveToInstall(h),
            npm: node.npmPath,
            root: this.deps.adaptersDir,
            agentId: h.def.id,
          })
        : []
    } else {
      const detection = await (this.deps.detect ?? detectAgent)(h.def, {
        ...lookup,
        nodeRuntime: this.deps.nodeRuntime,
        binaryOverride: harnessSettings?.binaryPath ?? null,
        node,
        adaptersDir: this.deps.adaptersDir,
        sessionRouterPath: this.deps.sessionRouterPath ?? null,
        versions: this.versionChoice(h),
        manifestRule: this.rule(h),
        ...(this.deps.isDesktopApp ? { isDesktopApp: this.deps.isDesktopApp } : {}),
        probeCli: (program, cliEnv, words, options) =>
          this.askVersion(program, cliEnv, words, options),
      })
      const adapter = detection.state === 'available' ? detection.adapter : null
      const running = adapter?.current ?? adapter?.fallback
      const log = (level: 'info' | 'warn' | 'error', message: string): void =>
        this.deps.diagnostics.log(level, message)
      ;[installedCli, plans, route] = await Promise.all([
        running ? readCliVersion(h.def.id, running.dir, log) : null,
        installable
          ? installPlans(installable, {
              ...lookup,
              archive: this.archiveToInstall(h),
              npm: node.npmPath,
              root: this.deps.adaptersDir,
              agentId: h.def.id,
            })
          : [],
        this.cliMethod(h, detection, env, node),
      ])
      effective = detection
    }
    h.detection = effective
    h.detectedBinaryPath = configuredBinaryPath
    h.installedCli = installedCli
    h.installPlans = plans
    h.cliMethod = route.method
    h.cliInstallTarget = route.target ?? null
    h.cliGlobal = route.global
    h.cliBrewCask = route.brewCask
    h.cliExternallyManaged = route.externallyManaged
    h.cliOtherManager = route.otherManager ?? null
    // A binary agent's own version is asked in the background, so detection never waits for it.
    // A routed program's launch command is the runtime the router runs on, not the program.
    const program =
      h.def.launch.kind === 'binary' && effective.state === 'available'
        ? binaryProgramOf(h.def, effective)
        : null
    if (program !== h.binaryProgram) {
      h.binaryProgram = program
      h.binaryVersion = null
      h.binaryVersionFailure = null
      h.binaryVersionAsked = null
    }
    const alreadyProbedVersion =
      !!program && effective.cli?.path === program && !!effective.cli.version
    if (alreadyProbedVersion) {
      h.binaryVersion = effective.cli!.version
      h.binaryVersionFailure = null
      h.binaryVersionAsked = null
    }
    for (const slot of this.agentsOf(h)) {
      // A running, installing, failed or recovering agent keeps its lifecycle state.
      const idle = !slot.launched && !slot.starting && !h.installing && slot.state !== 'failed'
      if (idle) {
        slot.state = effective.state
        slot.detail = effective.state === 'available' ? null : effective.detail
      }
    }
    if (!uninstalled && h.def.id === 'glm') {
      for (const slot of this.agentsOf(h)) {
        if (this.has(slot.id)) await this.readGlmSignIn(slot)
      }
    }
    if (!uninstalled && h.def.id === 'zcode') {
      for (const slot of this.agentsOf(h)) {
        if (this.has(slot.id)) await this.readZCodeSignIn(slot)
      }
    }
    if (!uninstalled && h.def.id === 'droid' && effective.state === 'available') {
      await this.usageLimits.droid.syncDetected(this.agentsOf(h), (id) => this.has(id))
    }
    if (!uninstalled && h.def.id === 'antigravity') {
      for (const slot of this.agentsOf(h)) {
        if (this.has(slot.id)) await this.usageLimits.readSignInMethod(slot)
      }
    }
    if (!uninstalled && h.def.id === 'claude-code' && effective.state === 'available') {
      for (const slot of this.agentsOf(h)) {
        if (this.has(slot.id)) await this.syncClaudeConfiguredAccount(slot)
      }
    }
    if (!uninstalled && h.def.id === 'codex' && effective.state === 'available') {
      for (const slot of this.agentsOf(h)) {
        if (this.has(slot.id)) await this.syncCodexLocalAccount(slot)
      }
    }
    this.emit(this.home(h))
    // A plugin's agent may be started by a program that is not itself, such as Node.js.
    if (program && !alreadyProbedVersion && !h.def.plugin) {
      const spec = effective.state === 'available' ? effective.spec : null
      const launchArgs = h.def.launch.kind === 'binary' ? h.def.launch.args : []
      const displayArgs = spec?.display.args ?? []
      const trimAt = displayArgs.length - launchArgs.length
      const runnerWords =
        spec &&
        spec.display.command !== program &&
        trimAt > 0 &&
        launchArgs.every((word, index) => displayArgs[trimAt + index] === word)
          ? displayArgs.slice(0, trimAt)
          : undefined
      const probeCommand = runnerWords && spec ? spec.display.command : program
      const probeEnv = runnerWords && spec ? { ...env, ...spec.display.env } : env
      h.binaryVersionAsked = this.askBinaryVersion(h, program, probeCommand, probeEnv, runnerWords)
    }
  }

  /**
   * How the user's own CLI, or a binary harness's program, was installed, and the package
   * manager's global install it lies in, if any.
   */
  private async cliMethod(
    h: Harness,
    detection: Detection,
    env: Env,
    node: Pick<NodeProbe, 'nodePath' | 'nodeVersion'> | null = null,
  ): Promise<ProgramRoute> {
    const none = { method: null, global: null, brewCask: null, externallyManaged: false }
    if (detection.cliCustomLauncher) return none
    const { platform } = this.deps
    const installs = { ...h.def.installs }
    installs.npm ??= this.programPackage(h) ?? undefined
    const found =
      detection.cli?.path ??
      (h.def.launch.kind === 'binary' && detection.state === 'available'
        ? (binaryProgramOf(h.def, detection) ?? undefined)
        : undefined)
    if (!found) return none
    const xdgDataHome = getEnv(env, 'XDG_DATA_HOME', platform)?.trim() || undefined
    const routeOf = (file: string) => {
      const method = installMethodOf(installs, file, {
        platform,
        home: os.homedir(),
        ...(xdgDataHome ? { xdgDataHome } : {}),
        scriptFolders: movedScriptFolders(installs, { platform, env }),
      })
      if (!method) return null
      const global = packageGlobalInstallOf(installs, file, platform)
      const brewCask = method === 'brew' ? brewCaskOf(installs, file, platform) : null
      return {
        method,
        target: file,
        global: global?.manager === method ? withProject(global, file) : null,
        brewCask,
        externallyManaged: false,
      }
    }
    const placed = (route: NonNullable<ReturnType<typeof routeOf>>) =>
      outsideProject(route, installs.npm, platform, () =>
        this.npmPrefix(this.deps.env.nodeProbe().npmPath),
      )
    const resolveReal =
      platform === 'win32' && this.deps.windowsNvmProxy?.fs
        ? this.deps.windowsNvmProxy.fs.realpath
        : realpath
    const real = await resolveReal(found).catch(() => found)
    for (const file of [found, real]) {
      const otherManager = otherManagerOf(installs, file, platform)
      if (otherManager) return { ...none, otherManager }
    }
    const foundIsSymlink = (await lstat(found).catch(() => null))?.isSymbolicLink() ?? false
    // Check package-manager shims first so a pnpm/Windows shim living under ~/.local/bin keeps its
    // package-manager method instead of falling into a script fallback folder. On POSIX, pnpm
    // resolves `$0` through symlinks before anchoring relative targets, so inspect `real` first
    // when `found` itself is a symlink; on Windows `%~dp0` follows the invoked path first.
    const shimCandidates =
      !foundIsSymlink || real === found
        ? [found]
        : platform === 'win32'
          ? [found, real]
          : [real, found]
    for (const candidate of shimCandidates) {
      const target = await shimTarget(candidate, platform)
      if (!target) continue
      const realTarget = await resolveReal(target).catch(() => target)
      const otherManager = otherManagerOf(installs, realTarget, platform)
      if (otherManager) return { ...none, otherManager }
      const fromShim = routeOf(target) ?? routeOf(realTarget)
      if (fromShim) return placed(fromShim)
    }
    if (platform !== 'win32' && foundIsSymlink) {
      const fromSymlinkGlobal = await symlinkGlobalRoute(found, routeOf)
      if (fromSymlinkGlobal) return fromSymlinkGlobal
    }
    const direct = routeOf(real)
    if (direct) return placed(direct)
    if (platform === 'win32') {
      const nvmProxyTarget = await resolveWindowsNvmProxyTarget(real, {
        found,
        env,
        node: node ?? this.deps.env.nodeProbe(),
        ...this.deps.windowsNvmProxy,
      })
      if (nvmProxyTarget) {
        const fromNvmProxy =
          routeOf(nvmProxyTarget) ??
          routeOf(await resolveReal(nvmProxyTarget).catch(() => nvmProxyTarget))
        if (fromNvmProxy) return fromNvmProxy
      }
    }
    const managedRoot =
      detection.state === 'available'
        ? detection.spec?.env?.CODEX_MANAGED_PACKAGE_ROOT?.trim() || null
        : null
    if (managedRoot) {
      const p = platform === 'win32' ? path.win32 : path.posix
      const fromRoot = routeOf(p.join(managedRoot, 'package.json'))
      if (fromRoot) return placed(fromRoot)
    }
    if (installs.npm && (await isLocalNpmWrapper(real, installs.npm, platform))) {
      return { method: 'npm', global: null, brewCask: null, externallyManaged: false }
    }
    const externallyManaged =
      isAppManagedBinaryPath(found, platform) || isAppManagedBinaryPath(real, platform)
    return { method: null, global: null, brewCask: null, externallyManaged }
  }

  /**
   * The npm package of the harness's own program, which npm, pnpm, bun or yarn may have installed
   * globally: its vendor's npm route, or a package harness's own package.
   */
  private programPackage(h: Harness): string | null {
    const { installs, launch } = h.def
    return installs?.npm ?? (launch.kind === 'package' ? launch.package : null)
  }

  /** A program's `--version` answer: the test's probe, or the cache the CLIs are asked through. */
  private askVersion(
    program: string,
    env: Env,
    words?: readonly string[],
    options?: CliProbeOptions,
  ): Promise<CliVersion> {
    return this.deps.probeCli
      ? this.deps.probeCli(program, env, words, options)
      : this.cliVersions.probe(program, env, words, options)
  }

  /**
   * A binary agent's version from `--version`, asked in the background as detection finds the
   * program: Settings shows it before the agent starts, and `initialize` reports its own after.
   */
  private async askBinaryVersion(
    h: Harness,
    program: string,
    probeCommand: string,
    env: Env,
    words?: readonly string[],
  ): Promise<void> {
    let answer: CliVersion
    try {
      answer = await this.askVersion(probeCommand, env, words)
    } catch (error) {
      answer = { error: (error as Error).message }
    }
    // A detection that moved on to another program has asked its own version.
    if (h.binaryProgram !== program) return
    if ('error' in answer) {
      h.binaryVersion = null
      // The same failure is logged once, however often detection asks again.
      if (h.binaryVersionFailure !== answer.error) {
        h.binaryVersionFailure = answer.error
        this.deps.diagnostics.log(
          'warn',
          `${h.def.name}: could not read its version: ${answer.error}`,
        )
      }
    } else {
      const prevVersion = h.binaryVersion
      h.binaryVersion = answer.version
      h.binaryVersionFailure = null
      if (prevVersion !== answer.version) {
        for (const slot of this.agentsOf(h)) {
          if (slot.limitsUnsupported) {
            slot.limitsUnsupported = false
            slot.limitsReadAt = 0
          }
        }
        const hasCached = this.agentsOf(h).some(
          (slot) => this.has(slot.id) && this.hooks.optionsKnown(slot.id),
        )
        if (hasCached) void this.configWatch.refreshStaleConfigOptions()
      }
    }
    this.emit(this.home(h))
  }

  async list(): Promise<AgentStatus[]> {
    await this.detectAll()
    // Re-evaluate configured third-party gateway accounts from local config files so edits to
    // Claude settings.json or Codex config.toml clear stale sign-in state on reconnect or list.
    const configuredChecks: Promise<unknown>[] = []
    for (const slot of this.slots.values()) {
      if (
        !this.has(slot.id) ||
        this.isDisabled(slot.id) ||
        slot.h.detection?.state !== 'available'
      ) {
        continue
      }
      if (slot.def.id === 'claude-code') {
        configuredChecks.push(this.syncClaudeConfiguredAccount(slot))
      } else if (slot.def.id === 'codex') {
        configuredChecks.push(
          this.syncCodexLocalAccount(slot, { reconcileRuntime: true, ignoreHidden: true }),
        )
      } else if (slot.def.id === 'antigravity') {
        configuredChecks.push(
          this.usageLimits.syncAntigravityIdentity(slot).then((sync) => {
            if (sync.accountSwitched) {
              return this.usageLimits.releaseAfterAntigravitySwitch(slot)
            }
            return undefined
          }),
        )
      } else if (slot.def.id === 'glm') {
        configuredChecks.push(this.readGlmSignIn(slot).catch(() => {}))
      } else if (slot.def.id === 'droid') {
        configuredChecks.push(this.usageLimits.droid.syncLocalConfig(slot).catch(() => {}))
      }
    }
    if (configuredChecks.length > 0) await Promise.all(configuredChecks)
    void this.configWatch.refreshStaleConfigOptions()
    return this.statuses()
  }

  /**
   * The harnesses whose user program the last detection found, in catalog order; call after
   * `detectAll`.
   */
  userPrograms(): HarnessId[] {
    return [...this.harnesses.values()]
      .filter((h) => !!h.detection && userProgramFound(h.def, h.detection, this.deps.adaptersDir))
      .map((h) => h.def.id)
  }

  /**
   * Detects `harnesses` again and waits for each binary program's `--version` answer, so callers
   * that report versions or compare them against updates see what is on disk now.
   */
  private async refreshHarnesses(
    harnesses: readonly Harness[],
    clearCache: boolean,
  ): Promise<void> {
    if (clearCache) this.cliVersions.clear()
    await this.detectEach(harnesses)
    await Promise.all(harnesses.map((h) => h.binaryVersionAsked))
  }

  async check(agentId?: AgentId): Promise<AgentStatus[]> {
    await this.detectAll()
    const harnesses = agentId ? [this.slot(agentId).h] : [...this.harnesses.values()]
    await this.refreshHarnesses(harnesses, true)
    return this.statuses()
  }

  async reloadEnvironment(): Promise<AgentStatus[]> {
    await this.deps.env.reload()
    return this.redetect()
  }

  /** Recycles idle processes (and defers busy ones) following the OS system proxy after it changes. */
  systemProxyChanged(): Promise<void> {
    return this.configWatch.reconcileSystemProxyChange()
  }

  /** Detects every harness again in the environment as it is now. */
  async redetect(): Promise<AgentStatus[]> {
    this.npmConfigs.clear()
    await this.refreshHarnesses([...this.harnesses.values()], true)
    // A recovered login shell or reloaded environment may reveal checkable harnesses that were
    // absent at startup, so re-evaluate the update check timer when background checks are active.
    if (this.updateChecksScheduled && !this.stopped) {
      if (this.updateTimer) clearTimeout(this.updateTimer)
      this.updateTimer = null
      this.scheduleUpdateChecks()
    }
    if (this.configWatch.openCodeWatchEnabled && !this.stopped)
      this.configWatch.syncOpenCodeWatchers()
    return this.statuses()
  }

  /**
   * Agents were added, renamed or removed, or a program was picked: sync the slots and detect the
   * affected harnesses again. The environment already carries each agent's folder. Returns the
   * agents removed.
   */
  async settingsChanged(previous: HostSettings, next: HostSettings): Promise<AgentId[]> {
    this.autoCompactPolicies.clear()
    const previousSlots = new Map(this.slots)
    const removed = this.syncAgents(next.addedAgents, next.agents)
    for (const h of this.harnesses.values()) {
      const before = registeredByDefault(h.def.id, previous.agents)
      const after = registeredByDefault(h.def.id, next.agents)
      if (before && !after) removed.push(h.def.id)
      // A newly added default instance shows at once; its slot already exists for the harness.
      else if (!before && after) {
        const home = this.home(h)
        if (!this.has(home.id)) continue
        await releaseSlotRemoval(home)
        if (!this.has(home.id)) continue
        if (h.def.id === 'glm') await this.readGlmSignIn(home)
        if (h.def.id === 'zcode') await this.readZCodeSignIn(home)
        if (h.def.id === 'droid') await this.usageLimits.droid.syncLocalConfig(home)
        if (h.def.id === 'claude-code') await this.syncClaudeConfiguredAccount(home)
        if (h.def.id === 'codex') await this.syncCodexLocalAccount(home)
        this.emit(home)
      }
    }
    const removedSlots = removed.map((id) => previousSlots.get(id)).filter((s): s is Slot => !!s)
    const gone = (s: Slot) => this.slots.get(s.id) !== s || !this.has(s.id)
    await Promise.all(removedSlots.map((s) => gone(s) && this.stopSlotForRemoval(s)))
    for (const agentId of removed) if (!this.has(agentId)) this.deps.removed?.(agentId)
    // Refresh file-backed token state for newly added or reconfigured accounts.
    for (const added of next.addedAgents) {
      const slot = this.slots.get(added.id)
      if (!slot) continue
      const prev = previous.addedAgents.find((item) => item.id === added.id)
      if (
        slot.def.id === 'antigravity' &&
        (!prev || prev.configDir !== added.configDir || prev.sharedConfig !== added.sharedConfig)
      ) {
        void this.usageLimits.readSignInMethod(slot)
        this.emit(slot)
      } else if (slot.def.id === 'claude-code' && (!prev || prev.configDir !== added.configDir)) {
        await this.syncClaudeConfiguredAccount(slot)
      } else if (slot.def.id === 'codex' && (!prev || prev.configDir !== added.configDir)) {
        await this.syncCodexLocalAccount(slot)
      } else if (slot.def.id === 'zcode' && (!prev || prev.configDir !== added.configDir)) {
        slot.zcodeConfigFingerprint = null
        await this.readZCodeSignIn(slot)
      } else if (slot.def.id === 'droid' && (!prev || prev.configDir !== added.configDir)) {
        await this.usageLimits.droid.syncLocalConfig(slot, { resetConfigDir: true })
      }
    }
    // Turning an agent off stops its process and deletes nothing.
    const off = (id: AgentId) => this.deps.settings().disabledAgents.includes(id)
    const turnedOff = next.disabledAgents.filter((id) => !previous.disabledAgents.includes(id))
    for (const id of previous.disabledAgents)
      if (!off(id) && this.has(id) && !this.slot(id).added) await releaseSlotRemoval(this.slot(id))
    const offSlots = turnedOff.filter(off).flatMap((id) => this.slots.get(id) ?? [])
    await Promise.all(
      offSlots.map((s) =>
        Promise.all([this.stopProcess(s), this.usageLimits.cancelAntigravityUsage(s)]),
      ),
    )
    // Recycle idle processes (and defer busy ones) whose effective proxy changed so the next start
    // picks up the new proxy environment without interrupting running turns.
    await this.configWatch.reconcileSettingsProxyChanges(
      previous,
      next,
      new Set<AgentId>([...removed, ...turnedOff]),
    )
    // A default agent's folder from before agents could be added can only be cleared, which
    // gives its account, limits and prepared session back to the harness's default folder.
    for (const h of this.harnesses.values()) {
      if (!h.def.configVariable) continue
      if (previous.agents[h.def.id]?.configDir === next.agents[h.def.id]?.configDir) continue
      const slot = this.home(h)
      slot.account = null
      slot.limits.clear()
      this.hooks.configChanged(slot.id)
    }
    // Turned on again, automatic updates take the target from the version the user moved to.
    const automatic = [...this.harnesses.values()].filter(
      (h) =>
        previous.agents[h.def.id]?.autoUpdate === false &&
        next.agents[h.def.id]?.autoUpdate !== false,
    )
    for (const h of automatic) h.stay = null
    // Detecting again rewrites each idle agent's guidance in the new language.
    const changed = [...this.harnesses.values()].filter(
      (h) =>
        previous.locale !== next.locale ||
        previous.agents[h.def.id]?.binaryPath !== next.agents[h.def.id]?.binaryPath ||
        previous.agents[h.def.id]?.configDir !== next.agents[h.def.id]?.configDir ||
        previous.agents[h.def.id]?.uninstalled !== next.agents[h.def.id]?.uninstalled ||
        previous.agents[h.def.id]?.autoUpdate !== next.agents[h.def.id]?.autoUpdate,
    )
    await this.detectEach(changed)
    for (const h of automatic) void this.autoUpdate(h)
    // The manifest in force changes with whether the download service may be asked.
    if (previous.downloadService !== next.downloadService) {
      if (!next.downloadService) void this.followTargets()
      else if (this.updateChecksOn()) void this.readListing()
    }
    if ((previous.checkAgentUpdates !== false) !== (next.checkAgentUpdates !== false)) {
      this.updateChecksSwitched()
    }
    // A rename or a switch for Kettu's server shows in the status; the switch changes what a
    // start gets, and waits for the next one.
    this.emitAll()
    if (this.configWatch.openCodeWatchEnabled && !this.stopped)
      this.configWatch.syncOpenCodeWatchers()
    return removed.filter((id) => !this.has(id))
  }

  // Lifecycle.

  runtime(agentId: AgentId): AgentRuntime | null {
    const slot = this.slots.get(agentId)
    return slot && this.has(agentId) && !this.isDisabled(agentId) && !slot.stopping
      ? slot.runtime
      : null
  }

  /**
   * 标记指定 Agent 当前运行实例及历史能力缓存不支持省略 `cwd` 的跨目录会话列表，
   * 并广播最新状态与持久化缓存，避免导入弹窗反复触发上游参数错误。
   */
  markListAllSessionsUnsupported(agentId: AgentId): void {
    const slot = this.slots.get(agentId)
    if (!slot) return
    let changed = false
    if (slot.runtime && slot.runtime.init.capabilities.listAllSessions !== false) {
      slot.runtime.init.capabilities.listAllSessions = false
      changed = true
    }
    if (slot.init && slot.init.capabilities.listAllSessions !== false) {
      slot.init.capabilities.listAllSessions = false
      changed = true
    }
    if (slot.initRecord && slot.initRecord.capabilities.listAllSessions !== false) {
      slot.initRecord = {
        ...slot.initRecord,
        capabilities: { ...slot.initRecord.capabilities, listAllSessions: false },
      }
      changed = true
    }
    if (changed) this.emit(slot)
  }

  /**
   * Starts the agent if needed; rejects with `agent_unavailable` when it cannot run. Everything is
   * checked again after each wait, so between the last check and `slot.starting` nothing else
   * runs, and callers that waited together share one start. A `quotaOnly` process is any other
   * caller's from the moment it asks.
   */
  async ensureReady(agentId: AgentId, quotaOnly = false): Promise<AgentRuntime> {
    // A session keeps its agent, which may have been removed since.
    this.registeredSlot(agentId)
    this.assertEnabled(agentId)
    await this.detectAll()
    for (let detected = false; ;) {
      const slot = this.registeredSlot(agentId)
      this.assertEnabled(agentId)
      if (!quotaOnly) slot.quotaOnly = false
      const { h } = slot
      if (slot.stopping) await slot.stopping
      else if (h.installing) await h.installing.catch(() => {})
      else if (slot.runtime?.connection.isClosed) await this.clearClosed(slot)
      else if (slot.runtime) {
        if (!(await this.configWatch.checkSystemProxyBeforeReuse(slot))) return slot.runtime
      } else if (slot.starting) return slot.starting
      else {
        // A background options read may have started before the update took the slot.
        if (slot.def.id === 'opencode' && openCodeAccountsBlocked(slot, this.deps.platform)) {
          throw new HostError('busy', t('agent.busyTask', { agent: h.def.name }))
        }
        if (detected || slot.state === 'failed') {
          slot.quotaOnly = quotaOnly
          return this.start(slot, startSpec(slot, this.stopped))
        }
        if (h.detection?.state !== 'available' || (await this.chosenLeft(h))) await this.detect(h)
        detected = true
      }
    }
  }

  /** Stops a process whose connection closed, once for all who find it, and lets its runtime go. */
  private clearClosed(slot: Slot): Promise<void> {
    slot.clearing ??= this.stopProcess(slot)
      .then(() => {
        if (slot.runtime?.connection.isClosed) {
          slot.runtime = null
          slot.startedAt = 0
        }
      })
      .finally(() => (slot.clearing = null))
    return slot.clearing
  }

  /** Whether the program picked in Settings has gone since it was detected, as after an update. */
  private async chosenLeft(h: Harness): Promise<boolean> {
    const chosen = this.deps.settings().agents[h.def.id]?.binaryPath
    if (!chosen || h.detection?.state !== 'available') return false
    return (await fileState(h.detection.movedBinary?.to ?? chosen)) === 'gone'
  }

  /**
   * Launches `spec`, or installs the adapter first when it is null. A new version that does not
   * start gives way to the install that ran before it.
   */
  private start(slot: Slot, spec: LaunchSpec | null): Promise<AgentRuntime> {
    const run = this.runStart(slot, spec).finally(() => (slot.starting = null))
    slot.starting = run
    return run
  }

  private async runStart(slot: Slot, spec: LaunchSpec | null): Promise<AgentRuntime> {
    const launch = async (): Promise<AgentRuntime> => {
      const chosen = spec ?? (await this.installPackage(slot))
      slot.protocol = preferredProtocol(
        slot.def,
        this.programVersion(slot.h, chosen),
        this.programRule(slot.h),
        slot.preferredFailed,
      )
      try {
        return await this.launch(slot, chosen)
      } catch (error) {
        if (this.leavePreferred(slot, error, chosen)) return this.launch(slot, chosen)
        const previous = await this.fallBack(slot, chosen, error)
        if (!previous) throw error
        return this.launch(slot, previous)
      }
    }
    try {
      const runtime = await launch()
      this.ranVersion(slot)
      this.cleanUpVersions(slot)
      this.sessionsChanged(slot.id)
      return runtime
    } catch (error) {
      const message = (error as Error).message
      // A start the quit or explicit stop cancelled did not fail either.
      if (
        error instanceof InstallCancelled ||
        isSpawnRetryAbortedError(error) ||
        this.stopped ||
        !this.has(slot.id)
      ) {
        slot.state = slot.h.detection?.state ?? 'available'
        slot.detail = null
        this.emit(slot)
        throw new HostError('agent_unavailable', message, {
          agentId: slot.id,
          state: slot.state,
        })
      }
      // The SDK it just installed needs a newer CLI than the user's: that is not a failure.
      const detection = slot.h.detection
      if (detection && detection.state !== 'available') {
        slot.state = detection.state
        slot.detail = detection.detail
        this.emit(slot)
        throw new HostError('agent_unavailable', detection.detail, {
          agentId: slot.id,
          state: slot.state,
        })
      }
      this.recordFailure(slot)
      slot.state = 'failed'
      slot.detail = message
      this.emit(slot)
      throw new HostError('agent_unavailable', slot.detail ?? message, {
        agentId: slot.id,
        state: slot.state,
      })
    }
  }

  /**
   * The version of the program a start runs: as detection read it from the user's program, or of
   * Kettu's own install of a package, which the `spec` it launches names. Null while unknown.
   */
  private programVersion(h: Harness, spec: LaunchSpec | null = null): string | null {
    const detection = h.detection
    if (detection?.state !== 'available') return null
    const installed = h.def.launch.kind === 'package' ? (spec?.version ?? null) : null
    return detection.cli?.version ?? h.binaryVersion ?? installed
  }

  /**
   * When a start over the harness's preferred interface fails, the agent starts over its
   * definition's protocol instead, and keeps to it while its program stays that version. False
   * when the start that failed already ran on the definition's protocol.
   */
  private leavePreferred(slot: Slot, error: unknown, spec: LaunchSpec): boolean {
    if (slot.protocol === null) return false
    if (
      error instanceof InstallCancelled ||
      isSpawnRetryAbortedError(error) ||
      this.stopped ||
      !this.has(slot.id)
    ) {
      return false
    }
    slot.preferredFailed = this.programVersion(slot.h, spec)
    slot.protocol = null
    this.deps.diagnostics.event(
      slot.id,
      'fall back',
      `its own interface did not start: ${(error as Error).message}`,
    )
    return true
  }

  /**
   * When a version of Kettu's own install that never ran fails to start, the install a start runs
   * without it runs instead, and that version is not taken again until the target moves on. Null
   * when no other install is there, so the start fails as any other.
   */
  private async fallBack(slot: Slot, spec: LaunchSpec, error: unknown): Promise<LaunchSpec | null> {
    const { h } = slot
    const { version } = spec
    if (
      error instanceof InstallCancelled ||
      isSpawnRetryAbortedError(error) ||
      this.stopped ||
      !this.has(slot.id)
    ) {
      return null
    }
    if (!version || (h.ran !== null && compareVersions(version, h.ran) === 0)) return null
    const before = h.failed
    h.failed = { version, reason: (error as Error).message }
    await this.detect(h)
    const detection = h.detection
    const next = detection?.state === 'available' ? detection.spec : null
    if (!next?.version || compareVersions(next.version, version) === 0) {
      h.failed = before
      await this.detect(h)
      return null
    }
    this.deps.diagnostics.event(
      slot.id,
      'fall back',
      `${version} did not start; ${next.version} runs`,
    )
    return next
  }

  /**
   * Notes the version of Kettu's own install a start ran, once it answered. A version that failed
   * before is forgiven once it or a newer one runs.
   */
  private ranVersion(slot: Slot): void {
    const { h } = slot
    const version = slot.launchSpec?.version
    if (!version || version === h.ran) return
    h.ran = version
    if (h.failed && compareVersions(version, h.failed.version) >= 0) h.failed = null
    this.emit(slot)
  }

  /** The environment the agent's process starts in. */
  private startEnv(slot: Slot): Env {
    if (slot.def.external) return externalEnv(this.deps.env.agentEnv(slot.id))
    if (slot.def.plugin) {
      // As a program the plugin runs itself: without the user's credentials.
      const env = programEnv(this.deps.env.agentEnv(slot.id))
      return {
        ...withPluginEnv(env, slot.def.launchEnv ?? {}, this.deps.platform),
        ...this.pluginTrees?.marker(slot.id),
        KETTU_MCP_SESSION: '1',
      }
    }
    // Tells the bridge of an entry Kettu wrote into the agent's own file that this is one of
    // Kettu's sessions, which hands the server itself.
    const base = { ...this.deps.env.agentEnv(slot.id), KETTU_MCP_SESSION: '1' }
    const launchEnv = this.deps.launchEnv?.(slot.id, base) ?? base
    if (slot.def.id === 'antigravity') {
      if (slot.added) {
        const keep = new Set<string>(Object.keys(slot.def.addedEnv ?? {}))
        const keyVar = slot.def.keySignIn?.variable
        if (keyVar && this.deps.envKeyIsSet?.(slot.id, keyVar) === true) {
          keep.add(keyVar)
        }
        return sanitizeAgyIsolatedEnv(launchEnv, this.deps.platform, keep)
      }
      return stripAgyFileTokenEnv(launchEnv, this.deps.platform)
    }
    if (slot.def.id === 'zcode') {
      // Map standard proxy vars to ZCODE_HTTP_PROXY / ZCODE_NO_PROXY; clear inherited ZCODE_*
      // proxy vars first when the user set an explicit per-agent proxy override.
      const override = this.deps.settings().agentProxies?.[slot.id]
      const zcodeEnv =
        override && override.mode !== 'follow'
          ? stripZCodeProxyEnv(launchEnv, this.deps.platform)
          : launchEnv
      return applyZCodeEnvCompat(zcodeEnv, this.deps.platform)
    }
    const own = slot.def.launchEnv ?? (slot.added ? slot.def.addedEnv : undefined)
    return own ? { ...launchEnv, ...own } : launchEnv
  }

  private async launch(slot: Slot, spec: LaunchSpec): Promise<AgentRuntime> {
    const { diagnostics } = this.deps
    const agentId = slot.id
    // A program picked in Settings is asked its version in the background, and a driver that
    // goes by the version would take one not answered yet for the oldest.
    if (
      (this.driver(slot).kind === 'hosted' && !slot.h.detection?.cli) ||
      (slot.def.id === 'antigravity' && slot.added)
    ) {
      await slot.h.binaryVersionAsked
    }
    if (slot.def.id === 'antigravity' && slot.added) {
      const knownVersion = this.programVersion(slot.h, spec)
      if (knownVersion && !supportsAgyIsolation(knownVersion)) {
        throw new HostError(
          'agent_unavailable',
          t('agent.agyIsolationTooOld', {
            version: knownVersion,
            minVersion: AGY_ISOLATION_MIN_VERSION,
          }),
        )
      }
      const p = this.deps.platform === 'win32' ? path.win32 : path.posix
      await mkdir(p.join(slot.added.configDir, '.gemini', 'antigravity-cli'), {
        recursive: true,
        mode: 0o700,
      })
      if (slot.added.sharedConfig) {
        await ensureSharedAgyConfig(slot.added.configDir, { platform: this.deps.platform })
      }
    }
    await this.deps.env.ready()
    const baseEnv = this.startEnv(slot)
    const env =
      protocolFor(slot.def, this.deps, slot.protocol) === 'codex-app-server'
        ? await withCodexOriginator(baseEnv, {
            platform: this.deps.platform,
            specEnv: spec.env,
          })
        : baseEnv
    // Read before the process runs: a changed key stops a running one, which waits for this start.
    // The agent itself reads its key only for its first model request, so it never has an older one.
    if (slot.def.id === 'glm') await this.readGlmSignIn(slot)
    this.registeredSlot(agentId)
    this.assertEnabled(agentId)
    if (this.stopped) throw new Error(t('agent.hostStopping', { agent: slot.name }))
    const mergedStartEnv = spec.env ? { ...env, ...spec.env } : env
    const geminiSavedAuth =
      slot.def.id === 'gemini'
        ? await inspectGeminiSavedAuth({
            env: mergedStartEnv,
            home: this.ownHome(slot),
            platform: this.deps.platform,
          })
        : null
    if (geminiSavedAuth && !geminiSavedAuth.ok) {
      this.authRequired(slot.id, { credentialExpired: geminiSavedAuth.reason === 'expired' })
      throw agentError(geminiOAuthAuthError(geminiSavedAuth.reason))
    }
    slot.state = 'starting'
    slot.detail = null
    slot.progress.clear()
    slot.runStderr.clear()
    slot.lastExit = null
    slot.lastChildExit = null
    slot.intentionalStop = false
    slot.terminatingLaunched = null
    slot.unresponsiveReason = null
    slot.livenessCheck = null
    slot.launchSpec = spec
    slot.launchConfig = this.configIn(slot, env)
    this.emit(slot)
    diagnostics.event(agentId, 'start', formatCommand(spec.display, this.deps.platform))
    const folderConfigOff = await this.folderConfigOff(slot, env)
    const folderConfigOffArgs = this.folderConfigOffArgs(slot, spec)
    const openCodeStartEnv = mergedStartEnv
    const openCodeStartSnapshot =
      slot.def.id === 'opencode'
        ? await fingerprintOpenCodeUserConfig({
            getEnv: (name) => getEnv(openCodeStartEnv, name, this.deps.platform),
            home: this.configWatch.openCodeHome(openCodeStartEnv),
            platform: this.deps.platform,
          })
        : null
    const codexStartState = await captureCodexLaunchState(
      this.codexAuthSyncHost(),
      slot,
      env,
      openCodeStartEnv,
      spec.env,
    )
    const claudeStartSnapshot =
      slot.def.id === 'claude-code'
        ? await fingerprintClaudeUserConfig({
            getEnv: (name) => getEnv(openCodeStartEnv, name, this.deps.platform),
            home: this.configWatch.openCodeHome(openCodeStartEnv),
            platform: this.deps.platform,
            chosen: this.chosenFolder(slot),
          })
        : null
    const program = await this.configWatch.lists.program(slot)
    const launchAbort = new AbortController()
    slot.launchAbort = launchAbort
    const driver = this.driver(slot)
    const launcherHandlesRetry =
      driver.kind === 'process' && typeof this.deps.launcher.launchAsync === 'function'
    const retryDelays = launcherHandlesRetry ? [] : this.timings.spawnRetryDelaysMs
    const maxAttempts = retryDelays.length + 1
    const geminiUnverifiedOAuth =
      geminiSavedAuth?.ok === true && geminiSavedAuth.localOAuthUnverified === true
    const timeoutMs = geminiUnverifiedOAuth
      ? Math.min(this.timings.initializeMs, GEMINI_UNVERIFIED_OAUTH_INITIALIZE_MS)
      : this.timings.initializeMs

    try {
      for (let attempt = 0; ; attempt++) {
        this.registeredSlot(agentId)
        this.assertEnabled(agentId)
        if (this.stopped || launchAbort.signal.aborted) {
          throw new SpawnRetryAbortedError(t('agent.hostStopping', { agent: slot.name }), {
            cause: launchAbort.signal.reason,
          })
        }

        let launched: AgentRun
        let connection: AgentConnection
        try {
          const connected = await this.connect(
            slot,
            spec,
            env,
            folderConfigOff,
            folderConfigOffArgs,
            launchAbort.signal,
          )
          launched = connected.launched
          connection = connected.connection
        } catch (error) {
          if (isSpawnRetryAbortedError(error)) throw error
          const busyCode = transientSpawnBusyCode(error)
          if (busyCode && (this.stopped || launchAbort.signal.aborted)) {
            throw new SpawnRetryAbortedError(t('agent.hostStopping', { agent: slot.name }), {
              cause: launchAbort.signal.reason,
            })
          }
          if (
            busyCode &&
            attempt < retryDelays.length &&
            this.has(agentId) &&
            !this.isDisabled(agentId)
          ) {
            const delayMs = retryDelays[attempt]!
            diagnostics.event(
              agentId,
              'spawn retry',
              `${busyCode} (attempt ${attempt + 1}/${maxAttempts}, retrying in ${delayMs}ms)`,
            )
            const waited = await sleepWithAbort(delayMs, launchAbort.signal)
            if (!waited || this.stopped || launchAbort.signal.aborted) {
              throw new SpawnRetryAbortedError(t('agent.hostStopping', { agent: slot.name }), {
                cause: launchAbort.signal.reason,
              })
            }
            continue
          }
          throw error
        }

        if (launcherHandlesRetry && slot.launchAbort === launchAbort) {
          slot.launchAbort = null
        }

        let exitedInfo: ExitInfo | null = null
        const exitedPromise = launched.exited.then((info) => {
          exitedInfo = info
          this.onExit(slot, launched, connection, info)
          return info
        })

        const abort = new AbortController()
        let timer: ReturnType<typeof setTimeout> | null = null
        let started: AgentRuntime | null = null
        const lost = new Promise<never>((_, reject) => {
          slot.failStart = (reason) =>
            reject(new Error(t('agent.startUnresponsive', { agent: slot.name, reason })))
        })
        lost.catch(() => {})
        try {
          const failExited = (info: ExitInfo): never => {
            const tail = startFailure(slot.progress.lastLines(200))
            const exit = exitText(slot.name, info)
            throw new Error(`${t('agent.exitedBeforeReady', { exit })}${tail ? ` ${tail}` : ''}`)
          }
          const init = launched.hasExited
            ? await exitedPromise.then(failExited)
            : await Promise.race([
                connection.initialize(this.deps.appVersion, abort.signal),
                new Promise<never>((_, reject) => {
                  if (slot.def.id === 'gemini') {
                    slot.onStartAuthPrompt = () => {
                      abort.abort()
                      reject(geminiOAuthAuthError('missing'))
                    }
                  }
                  timer = setTimeout(() => {
                    abort.abort()
                    reject(
                      geminiUnverifiedOAuth
                        ? geminiOAuthAuthError('missing')
                        : new Error(
                            t('agent.initializeTimeout', {
                              agent: slot.name,
                              seconds: String(timeoutMs / 1000),
                            }),
                          ),
                    )
                  }, timeoutMs)
                }),
                exitedPromise.then(failExited),
                lost,
              ])
          if (slot.launchAbort === launchAbort) slot.launchAbort = null
          this.registeredSlot(agentId)
          if (
            slot.def.id === 'antigravity' &&
            slot.added &&
            init.version &&
            !supportsAgyIsolation(init.version)
          ) {
            throw new HostError(
              'agent_unavailable',
              t('agent.agyIsolationTooOld', {
                version: init.version,
                minVersion: AGY_ISOLATION_MIN_VERSION,
              }),
            )
          }
          const runtime: AgentRuntime = {
            agentId,
            connection,
            init,
            kettu: this.kettuOn(agentId),
            used: (turn, sessionId) => this.deps.hiddenUsage?.(agentId, turn, sessionId),
            refusedModels: () => this.refusedLightModels.of(agentId, accountKey(slot)),
            beginHiddenSession: () =>
              trackHiddenSession(slot, runtime, () => this.sessionsChanged(slot.id)),
          }
          const prevInitVersion = slot.init?.version ?? null
          started = runtime
          slot.init = init
          if (
            init.version &&
            prevInitVersion &&
            init.version !== prevInitVersion &&
            slot.limitsUnsupported
          ) {
            slot.limitsUnsupported = false
            slot.limitsReadAt = 0
          }
          // The state file keeps booleans; how an agent titles its sessions comes with `initialize`.
          const remembered: Partial<AgentInit['capabilities']> = { ...init.capabilities }
          delete remembered.ownTitles
          // 握手本身不返回 version 时回退到已探测到的运行版本，避免重启后丢失能力缓存。
          const rememberedVersion = init.version ?? runningVersion(slot)
          slot.initRecord = rememberedVersion
            ? { version: rememberedVersion, capabilities: remembered }
            : null
          slot.runtime = runtime
          this.usageLimits.droid.noteRuntimeStarted(slot, mergedStartEnv)
          slot.startedAt = Date.now()
          slot.runtimeProgram = program
          slot.proxyRestartPending = false
          slot.unhealthyRestartPending = false
          if (openCodeStartSnapshot) {
            slot.openCodeRuntimeFingerprint = openCodeStartSnapshot.fingerprint
            slot.openCodeRuntimeProjectFingerprints.clear()
            slot.openCodeRestartPending = false
            slot.openCodeProbedFingerprint = null
          }
          applyCodexLaunchState(slot, codexStartState)
          if (claudeStartSnapshot) {
            slot.claudeRuntimeFingerprint = claudeStartSnapshot.fingerprint
            slot.claudeRuntimeConfigDir = claudeStartSnapshot.configDir
            slot.claudeRuntimeProjectFingerprints.clear()
            slot.claudeRefreshPending = false
            slot.claudeRestartPending = false
            slot.claudeProbedFingerprint = null
          }
          slot.state = 'ready'
          slot.detail = null
          if (init.capabilities.authStatus && connection.readAuthStatus) {
            const reading = connection.readAuthStatus().catch((error: unknown) => {
              diagnostics.log(
                'warn',
                `${slot.name}: auth/status failed: ${(error as Error).message}`,
              )
            })
            await this.awaitAccount(slot, connection, reading, lost)
          }
          if (slot.def.id === 'grok') {
            const reading = this.usageLimits
              .readGrokSignIn(slot, connection, init, false)
              .catch((error: unknown) => {
                diagnostics.log(
                  'warn',
                  `${slot.name}: its sign-in read failed: ${(error as Error).message}`,
                )
              })
            await this.awaitAccount(slot, connection, reading, lost)
          }
          if (slot.def.id === 'codebuddy' && !signsInWithKeyOnly(agentId)) {
            const reading = this.usageLimits
              .readCodebuddySignIn(slot, connection)
              .catch((error: unknown) => {
                diagnostics.log(
                  'warn',
                  `${slot.name}: its user info read failed: ${(error as Error).message}`,
                )
              })
            await this.awaitAccount(slot, connection, reading, lost)
          }
          if (slot.def.id === 'zcode' && !init.capabilities.authStatus) {
            await this.readZCodeSignIn(slot)
          }
          await Promise.race([lost, this.signInWithKey(slot, connection, init, env)])
          // A read only logs that the agent went away under it.
          if (launched.hasExited) await exitedPromise.then(failExited)
          if (connection.isClosed) {
            throw new AgentRequestError('closed', 'The agent connection closed')
          }
          void this.usageLimits.readSignInMethod(slot)
          await this.configWatch.recordStartupInitOptions(slot, runtime)
          diagnostics.event(agentId, 'ready', init.version ?? undefined)
          this.emit(slot)
          if (slot.optionsRefreshPending) {
            slot.optionsRefreshPending = false
            this.scheduleOptionsRefresh(slot)
          }
          return runtime
        } catch (error) {
          slot.intentionalStop = true
          connection.close()
          const info = await launched.stop(this.tools())
          if (!launched.hasExited) this.letGo(slot, launched, info)
          if (slot.launched === launched) slot.launched = null
          const exit = exitedInfo ?? info
          if (started) {
            if (slot.runtime === started) {
              slot.runtime = null
              slot.startedAt = 0
            }
            this.configWatch.clearOpenCodeRuntimeState(slot)
            this.configWatch.clearCodexRuntimeState(slot)
            this.configWatch.clearClaudeRuntimeState(slot)
            // `ensureReady` hands the runtime out while the account is read, so sessions may hold it.
            if (!this.stopped && this.hooks.liveSessions(agentId) > 0) {
              this.hooks.agentExited(agentId, { ...exit, error: (error as Error).message })
            }
          }
          const busyCode =
            transientSpawnBusyCode(error) ??
            transientSpawnBusyFailureCode(exit.errorCode, exit.error)
          if (busyCode && (this.stopped || launchAbort.signal.aborted)) {
            throw new SpawnRetryAbortedError(t('agent.hostStopping', { agent: slot.name }), {
              cause: launchAbort.signal.reason,
            })
          }
          if (
            busyCode &&
            attempt < retryDelays.length &&
            this.has(agentId) &&
            !this.isDisabled(agentId)
          ) {
            const delayMs = retryDelays[attempt]!
            diagnostics.event(
              agentId,
              'spawn retry',
              `${busyCode} (attempt ${attempt + 1}/${maxAttempts}, retrying in ${delayMs}ms)`,
            )
            slot.intentionalStop = false
            slot.terminatingLaunched = null
            slot.unresponsiveReason = null
            slot.livenessCheck = null
            slot.progress.clear()
            slot.runStderr.clear()
            const waited = await sleepWithAbort(delayMs, launchAbort.signal)
            if (!waited || this.stopped || launchAbort.signal.aborted) {
              throw new SpawnRetryAbortedError(t('agent.hostStopping', { agent: slot.name }), {
                cause: launchAbort.signal.reason,
              })
            }
            continue
          }
          if (error instanceof AgentRequestError && error.kind === 'auth_required') {
            if (await this.checkProxyUnreachable(slot.id, error)) {
              slot.proxySuppressedAuth = true
              throw new HostError('agent_error', agentError(error).message)
            }
            this.authRequired(slot.id, {
              credentialExpired: /\bexpired\b/i.test(error.message),
              error,
            })
            throw agentError(error)
          }
          this.noteNetworkError(slot.id, error)
          throw error instanceof AgentRequestError
            ? new Error(t('agent.initializeFailed', { agent: slot.name, reason: error.message }))
            : error
        } finally {
          slot.onStartAuthPrompt = null
          slot.failStart = null
          if (timer) clearTimeout(timer)
        }
      }
    } finally {
      if (slot.launchAbort === launchAbort) slot.launchAbort = null
    }
  }

  /**
   * Waits during a start for `reading`, a read of the account that never rejects. Rejects when the
   * agent no longer answers; one that still does, only slowly, starts without its account, which
   * the read applies once it is answered.
   */
  private async awaitAccount(
    slot: Slot,
    connection: AgentConnection,
    reading: Promise<unknown>,
    lost: Promise<never>,
  ): Promise<void> {
    const ms = this.timings.accountReadMs
    // Without a probe, only a whole wait with no message at all shows that the agent is gone, so
    // one that sent something in the first wait gets a second.
    for (let wait = 0; wait < 2; wait++) {
      const { heard } = slot
      let timer: ReturnType<typeof setTimeout> | undefined
      const answered = await Promise.race([
        lost,
        reading.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), ms)
        }),
      ]).finally(() => clearTimeout(timer))
      if (answered) return
      const probe = connection.probeLiveness?.().catch(() => true)
      const alive = probe ? await Promise.race([lost, probe]) : slot.heard !== heard
      if (!alive) {
        throw new Error(
          t('agent.accountReadTimeout', { agent: slot.name, seconds: String(ms / 1000) }),
        )
      }
      if (probe) break
    }
    this.deps.diagnostics.log(
      'warn',
      `${slot.name}: its account read is slow; starting without waiting for it`,
    )
  }

  restoreConfig(
    agentId: AgentId,
    config: readonly ConfigOption[],
    legacy?: unknown,
  ): ConfigOption[] {
    // Removed added agents no longer have their own slot; fall back to the harness slot so
    // stored threads remain readable without throwing Unknown agent.
    const slot = this.slots.get(agentId) ?? this.slots.get(harnessOf(agentId))
    if (!slot) return [...config]
    const restored = this.driver(slot).restoreConfig?.(config, legacy, agentId) ?? [...config]
    if (slot.def.id === 'pi' && !piPermissionModesEnabled(this.deps.settings())) {
      const origin =
        typeof legacy === 'object' && legacy !== null && 'origin' in legacy
          ? (legacy as { origin?: unknown }).origin
          : undefined
      const enforced = origin === 'routine' || origin === 'task' || origin === 'bot_work'
      if (!enforced) return restored.filter((option) => option.category !== 'mode')
    }
    return restored
  }

  private driver(slot: Slot): AgentDriver {
    return driverOf(slot.def, this.deps, slot.protocol)
  }

  /**
   * Resolves the CLI executable from a harness detection when compatible with the running spec:
   * - package/library harnesses (e.g. Claude Code) require the same loaded SDK entry (`spec.command`)
   * - binary harnesses (e.g. Pi, ZCode) require matching launch args and env so swapping the
   *   executable path alone stays valid without a full agent restart.
   */
  private detectedCli(
    slot: Slot,
    spec: LaunchSpec,
    detection: Detection | null,
  ):
    | { ok: true; path: string }
    | {
        ok: false
        needsRestart: boolean
        keepStarted?: boolean
        found: string | null
        reason: string
      } {
    const { h } = slot
    if (detection?.state !== 'available') {
      return {
        ok: false,
        needsRestart: false,
        found: null,
        reason: detection?.detail ?? t('agent.notAvailable', { agent: slot.name }),
      }
    }
    const detectedSpec = detection.spec ?? detection.adapter?.fallback?.spec ?? null
    if (slot.def.launch.kind === 'binary') {
      const found = detectedSpec?.command?.trim() || null
      if (
        found &&
        detectedSpec &&
        sameStringList(detectedSpec.args, spec.args) &&
        sameStringRecord(detectedSpec.env, spec.env)
      ) {
        return { ok: true, path: found }
      }
      return {
        ok: false,
        needsRestart: found !== null,
        found,
        reason: found
          ? t('agent.cliRestart', { agent: h.def.name, path: found })
          : t('agent.notAvailable', { agent: slot.name }),
      }
    }
    const found =
      detectedSpec?.cli?.trim() ||
      detection.cli?.path?.trim() ||
      (h.def.cli?.variable && detectedSpec?.env
        ? getEnv(detectedSpec.env, h.def.cli.variable, this.deps.platform)?.trim() || null
        : null)
    // A CLI that needs another install of the SDK than the running one cannot be swapped in.
    if (found && detectedSpec?.command === spec.command) {
      return { ok: true, path: found }
    }
    // An available package detection with no separate CLI path (e.g. bundled/env-injected CLI)
    // stays on the started executable while it remains on disk.
    if (!found && detectedSpec?.command === spec.command) {
      return {
        ok: false,
        needsRestart: false,
        keepStarted: true,
        found: null,
        reason: t('agent.notAvailable', { agent: slot.name }),
      }
    }
    return {
      ok: false,
      needsRestart: found !== null,
      found,
      reason: found
        ? t('agent.cliRestart', { agent: h.def.name, path: found })
        : t('agent.notAvailable', { agent: slot.name }),
    }
  }

  /**
   * A hosted agent's user CLI to start a process with: follows the harness's latest detected
   * program (so changing `binaryPath` in Settings takes effect on new sessions without restarting
   * running ones), or re-detects if the target disappeared or settings changed. Concurrent starts
   * share one detection.
   */
  private currentCli(slot: Slot, spec: LaunchSpec): (started: string) => Promise<string> {
    let finding: Promise<string> | null = null
    return async (started) => {
      const { h } = slot
      if (h.detecting) await h.detecting
      const configuredBinary = this.deps.settings().agents[h.def.id]?.binaryPath ?? null
      const detectionStale =
        h.detection !== null &&
        h.detectedBinaryPath !== undefined &&
        h.detectedBinaryPath !== configuredBinary
      if (!detectionStale && h.detection !== null) {
        const resolved = this.detectedCli(slot, spec, h.detection)
        if (resolved.ok && (await isExecutableFile(resolved.path, this.deps.platform))) {
          if (resolved.path !== started) {
            this.deps.diagnostics.event(slot.id, 'cli changed', `${started} -> ${resolved.path}`)
          }
          return resolved.path
        }
        // Keep running on the loaded SDK when only the SDK package updated in the background and
        // the CLI path itself did not change, or when the detection carries no external CLI path.
        if (
          !resolved.ok &&
          slot.def.launch.kind === 'package' &&
          ((resolved.needsRestart && resolved.found === started) || resolved.keepStarted) &&
          (await isExecutableFile(started, this.deps.platform))
        ) {
          return started
        }
      } else if (!detectionStale && h.detection === null && !configuredBinary) {
        if (await isExecutableFile(started, this.deps.platform)) return started
      }
      finding ??= this.findCliAgain(slot, spec, started).finally(() => (finding = null))
      return finding
    }
  }

  private async findCliAgain(slot: Slot, spec: LaunchSpec, previous: string): Promise<string> {
    const { h } = slot
    this.cliVersions.clear()
    await this.detect(h)
    const resolved = this.detectedCli(slot, spec, h.detection)
    if (resolved.ok) {
      if (resolved.path !== previous) {
        const stillThere = await isExecutableFile(previous, this.deps.platform)
        this.deps.diagnostics.event(
          slot.id,
          stillThere ? 'cli changed' : 'cli moved',
          stillThere
            ? `${previous} -> ${resolved.path}`
            : `${previous} is gone; ${resolved.path} runs`,
        )
      }
      return resolved.path
    }
    if (
      slot.def.launch.kind === 'package' &&
      ((resolved.needsRestart && resolved.found === previous) || resolved.keepStarted) &&
      (await isExecutableFile(previous, this.deps.platform))
    ) {
      return previous
    }
    const stillThere = await isExecutableFile(previous, this.deps.platform)
    const reason = h.detection?.state === 'available' ? null : h.detection?.reason
    // The picked program's own words already say that it is gone.
    const saysGone = reason?.kind === 'cannot-run' && !!reason.missing
    throw new AgentRequestError(
      'agent_error',
      stillThere || saysGone
        ? resolved.reason
        : t('agent.cliGone', { agent: h.def.name, path: previous, reason: resolved.reason }),
    )
  }

  /**
   * Starts the agent through its protocol's driver: over the stdio of the process the launcher
   * spawns, or as a run in the host whose processes are recorded and stopped as the agent's own.
   */
  /** What turns the folder's own config off for an `acp-folders` agent, its files written first. */
  private async folderConfigOff(slot: Slot, env: Env): Promise<Record<string, string> | null> {
    const off = slot.def.folderConfigOff
    if (!off) return null
    if (typeof off !== 'function') return { ...off }
    const dir = path.join(this.deps.adaptersDir, EXTENSIONS_FOLDER, slot.def.id)
    return off(dir, env, this.deps.platform)
  }

  /**
   * The launch arguments that turn the folder's own config off, unless the program is known to be
   * older than the version that takes them, which would refuse to start with them.
   */
  private folderConfigOffArgs(slot: Slot, spec: LaunchSpec): string[] | null {
    const off = slot.def.folderConfigOffArgs
    if (!off) return null
    const version = spec.version ?? slot.h.detection?.cli?.version ?? slot.h.binaryVersion
    return version && !versionAtLeast(version, off.since) ? null : [...off.args]
  }

  private async connect(
    slot: Slot,
    spec: LaunchSpec,
    env: Env,
    folderConfigOff: Record<string, string> | null = null,
    folderConfigOffArgs: string[] | null = null,
    launchSignal?: AbortSignal,
  ): Promise<{ launched: AgentRun; connection: AgentConnection }> {
    const driver = this.driver(slot)
    const home = this.ownHome(slot)
    const generation = ++slot.runGeneration
    slot.runEpoch = slot.accountEpoch
    const context = {
      def: slot.def,
      hooks: this.connectionHooks(slot, generation),
      spec,
      env,
      platform: this.deps.platform,
      toolLoopAbortCap: () => effectiveToolLoopAbortCap(this.deps.settings().toolLoopAbortCap),
      ...(home ? { home } : {}),
    }
    if (driver.kind === 'process') {
      const folder = this.folderArgs(slot)
      const run = folder.length > 0 ? { ...spec, args: [...spec.args, ...folder] } : spec
      const output: LaunchOutput = {
        stderr: (text) => this.onStderr(slot, text, generation),
        event: (event, detail) => this.deps.diagnostics.event(slot.id, event, detail),
      }
      const launched = this.deps.launcher.launchAsync
        ? await this.deps.launcher.launchAsync(slot.def, run, env, output, launchSignal)
        : this.deps.launcher.launch(slot.def, run, env, output)
      slot.launched = launched
      if (launched.pid !== null) {
        const root = { pid: launched.pid, startedAt: launched.startedAt }
        this.deps.trees?.launched(root)
        if (slot.def.plugin) this.pluginTrees?.keep(slot.id, String(root.pid), keptTree(root))
      }
      this.emitProcesses()
      return {
        launched,
        connection: driver.connect(launched.transport, {
          ...context,
          ...(launched.pid !== null
            ? { process: { pid: launched.pid, startedAt: launched.startedAt } }
            : {}),
        }),
      }
    }
    const run = new HostedRun(this.deps.platform, this.hostedHooks(slot))
    slot.launched = run
    // A harness that takes its folder with a flag gets it on every process a driver starts.
    const folder = this.folderArgs(slot)
    let connection: AgentConnection
    try {
      connection = driver.connect({
        ...context,
        spec: folder.length > 0 ? { ...spec, args: [...spec.args, ...folder] } : spec,
        env,
        platform: this.deps.platform,
        spawn: run.spawn,
        currentCli: this.currentCli(slot, spec),
        cliVersion: slot.h.detection?.cli?.version ?? slot.h.binaryVersion,
        kettuDir: path.join(this.deps.adaptersDir, EXTENSIONS_FOLDER, slot.def.id),
        nodeRuntime: this.deps.nodeRuntime,
        clineHostPath: this.deps.clineHostPath ?? null,
        ...(this.deps.claudeSettingsDir ? { claudeSettingsDir: this.deps.claudeSettingsDir } : {}),
        ...(this.deps.providerRunsDir ? { providerRuns: this.deps.providerRunsDir } : {}),
        ...(this.deps.waitForProviderRunsReady
          ? { waitForProviderRunsReady: this.deps.waitForProviderRunsReady }
          : {}),
        ...(folderConfigOff ? { folderConfigOff } : {}),
        ...(folderConfigOffArgs ? { folderConfigOffArgs } : {}),
        piPermissionModes: () => piPermissionModesEnabled(this.deps.settings()),
        toolPlugins: () => this.deps.toolPlugins?.() === true,
      })
    } catch (error) {
      slot.launched = null
      throw error
    }
    run.attach(connection)
    return { launched: run, connection }
  }

  /** How a run in the host records and stops the processes it spawns, as the agent's own. */
  private hostedHooks(slot: Slot, account = false): HostedRunHooks {
    const { diagnostics } = this.deps
    const agentId = slot.id
    return {
      stderr: (text) => (account ? diagnostics.stderr(agentId, text) : this.onStderr(slot, text)),
      event: (event, detail) => diagnostics.event(agentId, event, detail),
      spawned: (child) => {
        if (account) this.accountServers.set(child, slot)
        if (child.pid !== null) {
          this.deps.trees?.launched({ pid: child.pid, startedAt: child.startedAt })
        }
        this.emitProcesses()
      },
      exited: (child, info, aborted) => {
        this.accountServers.delete(child)
        if (
          !account &&
          !slot.intentionalStop &&
          !aborted &&
          (info.code !== 0 || info.signal !== null || info.error !== undefined)
        ) {
          slot.lastChildExit = { at: Date.now(), info }
        }
        void this.reapTree(slot, child)
        this.givenUp.delete(child)
        this.emitProcesses()
      },
      stop: (child, tools) => this.stopChild(slot, child, tools),
    }
  }

  private stopAccountServers(slots: Slot[]): Promise<void> {
    return stopOpenCodeAccounts(slots, this.accountServers, (slot, child) =>
      this.stopChild(slot, child, this.tools()),
    )
  }

  /** Stops a process a run in the host spawned as `stopProcess` stops an agent's own. */
  private async stopChild(slot: Slot, child: SpawnedAgent, tools: ToolOptions): Promise<void> {
    await this.noteTree(child)
    const info = await child.stop(tools)
    if (!child.hasExited) {
      const { diagnostics } = this.deps
      diagnostics.event(slot.id, 'stop failed', describeExit(info))
      diagnostics.log('warn', `A process ${slot.name} ran did not stop: ${describeExit(info)}`)
      this.givenUp.set(child, slot)
      this.emitProcesses()
    }
    await this.reapTree(slot, child)
  }

  /** The agent's process, or the processes its run in the host spawned. */
  private processesOf(slot: Slot): AgentRun[] {
    const { launched } = slot
    if (!launched) return []
    return launched instanceof HostedRun ? launched.children : [launched]
  }

  private onExit(
    slot: Slot,
    launched: AgentRun,
    connection: AgentConnection,
    info: ExitInfo,
  ): void {
    const agentId = slot.id
    this.deps.diagnostics.event(agentId, 'exit', describeExit(info))
    void this.reapTree(slot, launched)
    connection.close()
    if (this.givenUp.delete(launched)) {
      this.emitProcesses()
      // Only while the agent runs, since launchSpec also matches a start that failed initialize.
      if (!this.stopped && !this.givenUpRuns(slot) && slot.runtime) this.cleanUpVersions(slot)
    }
    if (slot.launched !== launched) return
    const unresponsiveReason = this.clearReleasedRuntime(slot)
    if (!slot.starting) {
      slot.optionsRefreshPending = false
      slot.agyOptionsRefreshPending = false
    }
    this.emitProcesses()
    if (slot.intentionalStop || slot.starting) {
      // A stop we asked for, or a start that failed and reports itself.
      if (!slot.starting) {
        slot.state = slot.h.detection?.state ?? 'available'
        slot.detail = null
        this.emit(slot)
      }
      return
    }
    const exitInfo: ExitInfo =
      unresponsiveReason && !info.error ? { ...info, error: unresponsiveReason } : info
    // Nothing restarts it: its sessions go back to closed, and the next one used starts it.
    slot.lastExit = { at: Date.now(), info: exitInfo }
    this.hooks.agentExited(agentId, exitInfo)
    if (this.recordFailure(slot)) {
      slot.state = 'failed'
      slot.detail = t('agent.stoppedTooOften', {
        detail: t('agent.exited', { exit: exitText(slot.name, exitInfo) }),
        count: this.timings.maxFailures,
      })
    } else {
      slot.state = slot.h.detection?.state ?? 'available'
      slot.detail = null
    }
    this.emit(slot)
  }

  private recordFailure(slot: Slot): boolean {
    const now = Date.now()
    slot.failures = slot.failures.filter((at) => now - at < this.timings.failureWindowMs)
    slot.failures.push(now)
    return slot.failures.length >= this.timings.maxFailures
  }

  // Adapter installs.

  /**
   * Installs the pinned adapter, or the version asked for, and returns how to run the install a
   * start now picks. When the pinned one fails and an older version is installed, returns that one
   * instead and says so in the status. Another agent of the harness that starts meanwhile waits
   * for this install rather than run its own.
   */
  private async installPackage(
    slot: Slot,
    request: { version?: string; alongside?: boolean; fallback?: boolean } = {},
  ): Promise<LaunchSpec> {
    const { h } = slot
    if (h.packageInstall && request.version === undefined) {
      await h.packageInstall.catch(() => {})
      const spec = h.detection?.state === 'available' ? h.detection.spec : null
      if (spec) return spec
    }
    const run = this.installPackageNow(slot, request)
    h.packageInstall = run
    try {
      return await run
    } finally {
      if (h.packageInstall === run) h.packageInstall = null
    }
  }

  private async installPackageNow(
    slot: Slot,
    request: { version?: string; alongside?: boolean; fallback?: boolean },
  ): Promise<LaunchSpec> {
    const { h } = slot
    if (this.stopped) {
      throw new InstallCancelled(t('agent.notInstalledStopping', { agent: h.def.name }))
    }
    const detection = h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    if (!detection || detection.state !== 'available' || !adapter) {
      throw new Error(t('agent.noAdapter', { agent: h.def.name }))
    }
    const { diagnostics, platform } = this.deps
    const harnessId = h.def.id
    const version = request.version ?? adapter.version
    // The SDK never brings the CLI of its own: only the user's runs.
    const withoutCli = !!h.def.cli
    slot.state = 'installing'
    slot.detail = null
    slot.progress.clear()
    this.emit(slot)
    const abort = new AbortController()
    h.installAbort = abort
    const started = Date.now()
    diagnostics.event(slot.id, 'install', `${adapter.package}@${version}`)
    try {
      if (!adapter.npm) throw new Error(t('agent.noNpm'))
      await (this.deps.install ?? installAdapter)({
        root: this.deps.adaptersDir,
        agentId: harnessId,
        package: adapter.package,
        version,
        npm: adapter.npm,
        nodeVersion: adapter.nodeVersion,
        platform,
        env: await this.network.toolEnv(harnessId),
        timeoutMs: this.timings.installMs,
        signal: abort.signal,
        onOutput: (text) => this.onProgress(slot, text),
        ...(request.alongside ? { alongside: true } : {}),
        ...(withoutCli ? { withoutCli: true } : {}),
      })
      diagnostics.event(slot.id, 'installed', `${version} in ${Date.now() - started} ms`)
      h.adapterNote = null
      await this.detect(h)
      const detected = h.detection?.state === 'available' ? h.detection : null
      const spec = detected?.spec ?? null
      // The SDK just installed may need a newer CLI than the user's, which detection now says.
      if (!spec) {
        throw new Error(
          h.detection?.state === 'available'
            ? t('agent.incompleteInstall', { name: `${adapter.package} ${version}` })
            : h.detection?.detail,
        )
      }
      return spec
    } catch (error) {
      const message = (error as Error).message
      diagnostics.event(slot.id, 'install failed', message)
      const text = withoutCli
        ? t('agent.sdkInstallFailed', { agent: h.def.name, command: h.def.cli?.command, message })
        : t('agent.installFailed', { agent: h.def.name, message })
      if (abort.signal.aborted) throw new InstallCancelled(text, { cause: error })
      if (adapter.fallback && request.fallback !== false) {
        h.adapterNote = t('agent.runningFallback', {
          fallback: adapter.fallback.version,
          version,
          message,
        })
        return adapter.fallback.spec
      }
      throw new Error(text, { cause: error })
    } finally {
      h.installAbort = null
    }
  }

  /**
   * Once the install a start picks runs, the installs before it go, but the latest of another
   * version, which a failed start falls back to. One installed after it, such as an update that
   * finished meanwhile, stays. While a process its stop gave up still runs, possibly from an older
   * install, nothing goes until the last one exits.
   */
  private cleanUpVersions(slot: Slot): void {
    const { h } = slot
    const detection = h.detection
    const { launch } = h.def
    if (detection?.state !== 'available') return
    if (detection.release?.dir) {
      this.cleanUpArchives(slot, detection.release.dir)
      return
    }
    if (launch.kind !== 'package') return
    const current = detection.adapter?.current
    if (!current || !detection.spec || slot.launchSpec !== detection.spec) return
    if (h.cleanedDir === current.dir) return
    if (this.agentsOf(h).some((agent) => this.givenUpRuns(agent))) return
    h.cleanedDir = current.dir
    const harnessId = h.def.id
    removeStaleInstalls(this.deps.adaptersDir, harnessId, launch.package, current).then(
      (removed) => {
        if (removed.length > 0) {
          this.deps.diagnostics.event(slot.id, 'removed', removed.join(', '))
        }
      },
      (error: unknown) =>
        this.deps.diagnostics.log(
          'warn',
          `${h.def.name}: could not remove older versions: ${(error as Error).message}`,
        ),
    )
  }

  /**
   * Once the archive install a start picks runs, the installs before it go, but the latest of
   * another version. A native program may still read files of its folder while it runs, so they
   * stay while another agent of the harness runs another program, and are removed at a later start.
   */
  private cleanUpArchives(slot: Slot, dir: string): void {
    const { h } = slot
    const detection = h.detection
    if (detection?.state !== 'available' || !detection.spec) return
    if (slot.launchSpec !== detection.spec || h.cleanedDir === dir) return
    const command = detection.spec.command
    const others = this.agentsOf(h).some(
      (agent) => agent.launched && agent.launchSpec?.command !== command,
    )
    if (others || this.agentsOf(h).some((agent) => this.givenUpRuns(agent))) return
    h.cleanedDir = dir
    void (async () => {
      const keep = (await listArchiveInstalls(this.deps.adaptersDir, h.def.id)).find(
        (install) => install.dir === dir,
      )
      if (!keep) return
      const removed = await removeStaleArchives(this.deps.adaptersDir, h.def.id, keep)
      if (removed.length > 0) this.deps.diagnostics.event(slot.id, 'removed', removed.join(', '))
    })().catch((error: unknown) =>
      this.deps.diagnostics.log(
        'warn',
        `${h.def.name}: could not remove older versions: ${(error as Error).message}`,
      ),
    )
  }

  /** Refuses a second install or update while one runs. */
  private assertNoInstall(h: Harness): void {
    const installing = this.agentsOf(h).some((slot) => slot.state === 'installing')
    if (h.task?.state === 'running' || h.installing || installing) {
      throw new HostError('busy', t('agent.busyTask', { agent: h.def.name }))
    }
  }

  /** The sessions open with any of the harness's agents, including active hidden sessions. */
  private liveSessionsOf(h: Harness): number {
    return this.agentsOf(h).reduce((sum, slot) => sum + liveSessionCount(slot, this.hooks), 0)
  }

  /**
   * Removes what Kettu installed for the harness, and asks the harness's own installer to remove
   * the user's program when asked. Agents and their sessions are handled by the settings change
   * that follows; external configuration and user-installed programs are never deleted here.
   */
  async uninstall(
    agentId: AgentId,
    removeProgram = false,
  ): Promise<{ command: string | null; error: string | null }> {
    const { h } = this.slot(agentId)
    await this.detectAll()
    if (!h.detection) await (h.detecting ?? this.detect(h))
    if (h.task?.state === 'running') {
      throw invalidParams(t('agent.uninstall.busy', { agent: h.def.name }))
    }
    const adapterDir = path.join(this.deps.adaptersDir, h.def.id)
    const hasAdapter = (await stat(adapterDir).catch(() => null)) !== null
    if (!isHarnessInstalled(this.status(h.home)) && !hasAdapter) {
      throw invalidParams(t('agent.notInstalled', { agent: h.def.name }))
    }
    const program = removeProgram ? this.programUninstall(h) : null
    await this.stopAutoUpdate(h)
    for (const slot of this.agentsOf(h)) await this.stopProcess(slot)
    await rm(adapterDir, { recursive: true, force: true })
    // What the stopped processes reported belongs to the install that is gone.
    for (const slot of this.agentsOf(h)) {
      slot.init = null
      slot.initRecord = null
    }
    this.deps.diagnostics.event(h.def.id, 'uninstall', 'removed what Kettu installed')
    h.latest = h.skipped = h.cliSkipped = h.task = h.detection = null
    h.installedCli = h.ran = h.stay = h.failed = h.moved = null
    if (!program) return { command: null, error: null }
    await this.deps.env.ready()
    const { platform } = this.deps
    const env = this.deps.env.agentEnv()
    const found = program.lookUp
      ? await findCommand(program.program, commandLookup(platform, env))
      : null
    const run = await runProgram({
      program: found ?? program.program,
      args: program.args,
      cwd: os.homedir(),
      env,
      platform,
      timeoutMs: this.timings.installMs,
    })
    return {
      command: program.command,
      error: programFailure(program.command, run, this.timings.installMs),
    }
  }

  /** How to remove the user's own program, when its install route has a safe opposite. */
  private programUninstall(
    h: Harness,
  ): { command: string; program: string; args: string[]; lookUp?: boolean } | null {
    const { installs } = h.def
    if (h.def.launch.kind === 'uvx') {
      const args = ['cache', 'clean', h.def.launch.package]
      return {
        command: formatCommand({ command: 'uv', args }, this.deps.platform),
        program: 'uv',
        args,
      }
    }
    const method = h.cliMethod
    const global = h.cliGlobal
    const npmPackage = this.programPackage(h)
    if (global && npmPackage && global.manager === method) {
      const plan = uninstallPlan(global.manager, npmPackage, global.dir, this.deps.platform)
      const npm = this.deps.env.nodeProbe().npmPath
      if (!plan || (plan.tool === 'npm' && !npm)) return null
      // pnpm, bun and yarn are looked up when it runs, since `pnpm.cmd` does not start by name.
      const program = plan.tool === 'npm' ? npm! : plan.tool
      return { command: plan.command, program, args: plan.args, lookUp: plan.tool !== 'npm' }
    }
    if (!installs) return null
    if (method === 'brew') {
      const caskName = h.cliBrewCask ?? installs.brewCask
      const name = caskName ?? installs.brew
      if (!name) return null
      const args = caskName ? ['uninstall', '--cask', name] : ['uninstall', name]
      return {
        command: formatCommand({ command: 'brew', args }, this.deps.platform),
        program: 'brew',
        args,
      }
    }
    if (method === 'winget' && installs.winget) {
      const args = ['uninstall', installs.winget]
      return {
        command: formatCommand({ command: 'winget', args }, this.deps.platform),
        program: 'winget',
        args,
      }
    }
    return null
  }

  /**
   * Deletes the installed adapter and installs it again, while no session uses any of the
   * harness's agents. The harness is claimed before the first await, so a start that comes
   * meanwhile waits for the result.
   */
  async reinstall(agentId: AgentId): Promise<void> {
    const { h } = this.slot(agentId)
    const home = this.home(h)
    const agents = this.agentsOf(h)
    const { launch } = h.def
    if (launch.kind !== 'package') {
      throw invalidParams(t('detect.notInstalledByKettu', { agent: h.def.name }))
    }
    if (h.installing || agents.some((slot) => slot.starting)) {
      throw new HostError('busy', t('agent.busyInstalling', { agent: h.def.name }))
    }
    if (h.task?.state === 'running') {
      throw new HostError('busy', t('agent.busyTask', { agent: h.def.name }))
    }
    if (this.liveSessionsOf(h) > 0) {
      throw new HostError('busy', t('agent.closeSessionsFirst', { agent: h.def.name }))
    }
    const stillRunning = (): HostError =>
      new HostError('busy', t('agent.stillRunning', { agent: h.def.name }))
    const givenUp = (): boolean => agents.some((slot) => this.givenUpRuns(slot))
    if (givenUp()) throw stillRunning()
    const run = (async () => {
      await this.detectAll()
      await this.stopAutoUpdate(h)
      await Promise.all(agents.map((slot) => this.stopProcess(slot)))
      // A process its stop gave up may still run from the install, which must not go under it.
      if (givenUp()) throw stillRunning()
      // The install a start runs goes, and the same version comes back.
      const detected = h.detection?.state === 'available' ? h.detection.adapter : null
      const removed = detected?.current ?? null
      if (removed) await removeInstall(removed.dir)
      h.cleanedDir = null
      for (const slot of agents) {
        slot.failures = []
        slot.state = 'available'
        slot.detail = null
      }
      await this.detect(h)
      if (h.detection?.state !== 'available') {
        throw new HostError(
          'agent_unavailable',
          h.detection?.detail ?? t('agent.cannotInstall', { agent: h.def.name }),
        )
      }
      try {
        await this.installPackage(home, {
          version: removed?.version ?? detected?.version,
          alongside: true,
        })
        home.state = 'available'
      } catch (error) {
        if (error instanceof InstallCancelled) {
          home.state = h.detection?.state ?? 'available'
          home.detail = null
          return
        }
        home.state = 'failed'
        home.detail = (error as Error).message
        throw new HostError('agent_unavailable', home.detail, { agentId, state: 'failed' })
      } finally {
        this.emit(home)
      }
    })()
    h.installing = run
    try {
      await run
    } finally {
      h.installing = null
    }
  }

  // Updates and installs the user asks for.

  /** The keys the manifest's signature is checked against. */
  private get manifestKeys(): readonly string[] {
    return this.deps.manifestKeys ?? MANIFEST_KEYS
  }

  /**
   * The manifest in force: the newer of the one read from the download service and the bundled
   * one, or only the bundled one while the download service is not to be asked.
   */
  manifest(): HarnessManifest | null {
    const read = this.deps.settings().downloadService ? this.readManifest : null
    const bundled = this.bundledManifest
    if (!read || !bundled) return read ?? bundled
    return read.sequence >= bundled.sequence ? read : bundled
  }

  /** The manifest's rule for the harness at this version of Kettu; null when it has none. */
  private rule(h: Harness): HarnessRule | null {
    return ruleFor(this.manifest(), h.def.id, this.deps.appVersion)
  }

  /**
   * The rule for the user's own program: a harness that runs it as its program, whose versions the
   * manifest names, one whose own program runs in place of Kettu's install of it, or a harness
   * whose user CLI carries its own manifest key beside Kettu's package (such as `claude-cli`
   * beside `claude-code`'s SDK).
   */
  private programRule(h: Harness): HarnessRule | null {
    const detection = h.detection
    const own = detection?.state === 'available' && !!detection.release
    if (h.def.launch.kind === 'binary') return own ? null : this.rule(h)
    if (h.def.cli?.manifestId) {
      return ruleFor(this.manifest(), h.def.cli.manifestId, this.deps.appVersion)
    }
    return this.replacesInstall(h) ? this.rule(h) : null
  }

  /** Whether the user's own program runs in place of what Kettu installs for the harness. */
  private replacesInstall(h: Harness): boolean {
    const detection = h.detection
    const { kind } = h.def.launch
    return (
      (kind === 'package' || kind === 'uvx') &&
      !h.def.cli &&
      detection?.state === 'available' &&
      !!detection.cli
    )
  }

  /**
   * The versions of the user's own program the harness runs, as an npm range, which an update of
   * it stays within: a package harness's, while that program runs in place of Kettu's install.
   * Null for any version.
   */
  private ownRange(h: Harness): string | null {
    const { launch } = h.def
    return launch.kind === 'package' && this.replacesInstall(h) ? programRange(launch) : null
  }

  /**
   * Whether Kettu's own install of the harness moves to a target version: it follows the Registry,
   * or the manifest recommends a version of it. The others keep their bundled version and their
   * vendor's updates.
   */
  private targeted(h: Harness): boolean {
    return followsRegistry(h.def) || this.target(h) !== null
  }

  /** Whether the harness moves to its target and updates by itself, as by default. */
  private automatic(h: Harness): boolean {
    return this.targeted(h) && this.deps.settings().agents[h.def.id]?.autoUpdate !== false
  }

  /** The release the harness moves to; null for one that has no target. */
  private target(h: Harness): TargetRelease | null {
    const { platform } = this.deps
    return targetRelease(h.def, this.listing, this.bundled, platform, process.arch, this.rule(h))
  }

  /**
   * Whether the user's CLI runs the SDK at `version`, for a harness whose SDK pins its CLI; null
   * while that is not known, before detection or npm's answer. True for the other harnesses, for a
   * CLI the environment names, which runs whatever its version, and for a version no newer than
   * the one that ran, since an SDK's CLI grows with it.
   */
  private cliFits(h: Harness, version: string): boolean | null {
    if (!h.def.cli?.pinsVersion) return true
    if (h.ran && compareVersions(version, h.ran) <= 0) return true
    if (!h.detection) return null
    const mine = h.detection.cli
    if (!mine?.version || mine.variable) return true
    const known = h.targetCli && sameVersion(h.targetCli.version, version) ? h.targetCli : null
    if (!known) return null
    return !known.cli || compareVersions(mine.version, known.cli) >= 0
  }

  /**
   * Which installed version a start runs: the target, with automatic updates on; with them off,
   * the version the user moved to or the one that ran last; for a harness without a target, the
   * bundled version and up. An SDK whose target needs a newer CLI than the user's runs as one
   * without a target, and keeps the one that ran while that is not known. Null for a harness
   * Kettu never installs.
   */
  private versionChoice(h: Harness): VersionChoice | null {
    const { def } = h
    if (!installsOwn(def)) return null
    const minimum = minimumOf(def)
    const rule = this.rule(h)
    const accepted = (version: string): boolean =>
      usable(rule, version) && acceptsVersion(def, this.bundled, version)
    const known = {
      ...(minimum ? { minimum } : {}),
      ...(h.failed ? { failed: h.failed.version } : {}),
      ...(h.ran ? { ran: h.ran } : {}),
      refused: (version: string) => !accepted(version),
    }
    const bundled = bundledRelease(def, this.bundled, this.deps.platform, process.arch)
    const target = this.target(h)
    const fits = target ? this.cliFits(h, target.version) : true
    if (!this.targeted(h) || fits === false) {
      return bundled ? { wanted: bundled.version, floor: true, ...known } : null
    }
    // Until the user's CLI is known to run the target, the version that ran keeps running, unless
    // the manifest withdrew it.
    const kept = fits === null && h.ran && accepted(h.ran) ? [h.ran] : []
    const stays = this.automatic(h) ? kept : [h.stay, h.ran]
    const next = fits === true ? target?.version : undefined
    const wanted = [...stays, next, bundled?.version].find(
      (version): version is string => !!version && acceptsVersion(def, this.bundled, version),
    )
    return wanted ? { wanted, ...known } : null
  }

  /** The archive a first install of the harness takes on this platform. */
  private archiveToInstall(h: Harness): { version: string; entry: ArchiveEntry } | null {
    const release =
      this.target(h) ?? bundledRelease(h.def, this.bundled, this.deps.platform, process.arch)
    return release?.kind === 'archive' ? { version: release.version, entry: release.entry } : null
  }

  /**
   * The version of Kettu's own install a start runs: a package, a release archive or a uvx
   * package; null while the user's own program runs or nothing is installed.
   */
  private ownVersion(h: Harness): string | null {
    const detection = h.detection
    if (detection?.state !== 'available') return null
    const { adapter } = detection
    if (adapter) return (adapter.current ?? adapter.fallback)?.version ?? null
    return detection.release?.version ?? null
  }

  /**
   * The update to offer. A harness with a target, with automatic updates off, is offered its
   * target whenever it differs from the version a start runs, an older one too after a
   * withdrawal. A vendor's package is offered what the last check found against the install a
   * start runs, unless the manifest says it does not work, and one that runs an install below its
   * floor, because the floor could not be installed, the floor at least.
   */
  private updateOf(h: Harness): AgentUpdate | null {
    if (this.targeted(h)) return this.targetUpdate(h)
    const detection = h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    const running = adapter?.current ?? adapter?.fallback
    if (!adapter || !running) return null
    let offered = decideUpdate(h.latest, {
      version: running.version,
      cliVersion: h.installedCli,
    })
    // A version that failed to start, or that the manifest says does not work, is not offered.
    if (offered && h.failed && compareVersions(offered.adapterVersion, h.failed.version) === 0) {
      offered = null
    }
    if (offered && !usable(this.rule(h), offered.adapterVersion)) offered = null
    // Only a newer adapter is an update, and it comes without a CLI. One that needs a newer CLI
    // than the user's waits until theirs is updated, which updating the CLI does at once.
    if (offered && h.def.cli) {
      const mine = detection?.state === 'available' ? detection.cli : undefined
      const outgrown =
        h.def.cli.pinsVersion &&
        !!offered.cliVersion &&
        !!mine?.version &&
        !mine.variable &&
        compareVersions(mine.version, offered.cliVersion) < 0
      offered =
        !outgrown && compareVersions(offered.adapterVersion, running.version) > 0
          ? { adapterVersion: offered.adapterVersion, cliVersion: null }
          : null
    }
    if (adapter.current) return offered
    return offered && compareVersions(offered.adapterVersion, adapter.version) >= 0
      ? offered
      : { adapterVersion: adapter.version, cliVersion: null }
  }

  /**
   * The target on offer to a harness with a target and automatic updates off, or to one with them
   * on whose target is an archive without a SHA-256, which they do not install. A version that
   * failed to start, or an SDK that is not known to run on the user's CLI, is none.
   */
  private targetUpdate(h: Harness): AgentUpdate | null {
    const running = this.ownVersion(h)
    const target = this.target(h)
    if (!running || !target || compareVersions(target.version, running) === 0) return null
    if (this.automatic(h) && !unhashed(target)) return null
    if (h.failed && compareVersions(h.failed.version, target.version) === 0) return null
    if (this.cliFits(h, target.version) !== true) return null
    return { adapterVersion: target.version, cliVersion: null }
  }

  /**
   * The user's own program, as detection found it: the SDK's CLI or a binary harness's program.
   */
  private userProgram(h: Harness): { path: string; version: string | null } | null {
    const detection = h.detection
    if (detection?.cli) return { path: detection.cli.path, version: detection.cli.version }
    if (h.def.launch.kind !== 'binary' || detection?.state !== 'available' || !detection.spec) {
      return null
    }
    const program = binaryProgramOf(h.def, detection)
    return program ? { path: program, version: h.binaryVersion } : null
  }

  /**
   * The user's own program of a binary harness that detection named no CLI for: one with an npm
   * route but no `cli` of its own, such as Kilo Code's, whose updates Kettu reads from npm, or one
   * Homebrew installed, whose updates Homebrew tells, or one with a `cli` whose program was picked
   * in Settings, which runs as it is. It shows as the harness's CLI. Null while Kettu's own install
   * runs, since that one updates through the registry, or while none was found. `reported` is the
   * version the running agent named, for when the program was not asked.
   */
  private ownProgram(
    h: Harness,
    reported: string | null,
  ): { command: string; installed: InstalledCli } | null {
    const { launch, installs, cli } = h.def
    if (launch.kind !== 'binary' || this.release(h)) return null
    const checked = !!installs?.npm || !!installs?.versionCheck || this.programSource(h) !== null
    if (cli ? h.detection?.cli : !checked) return null
    const mine = this.userProgram(h)
    if (!mine) return null
    const installed = {
      path: mine.path,
      version: mine.version ?? reported,
      variable: null,
      problem: null,
    }
    return { command: cli?.command ?? launch.command, installed }
  }

  /**
   * A newer version of the user's own program than the one it runs: from npm or Homebrew, or, for
   * one too old to run, at least the oldest that runs, which its own update brings before any
   * check. One whose install route tells no newer versions is offered none of them, whatever an
   * earlier check kept.
   */
  private cliUpdateVersion(h: Harness): string | null {
    const mine = this.userProgram(h)
    const problem = h.detection?.cli?.problem
    const latest = this.canCheckProgram(h) ? h.cliLatest : null
    // A newest version the manifest says does not work is not offered, nor one the harness would
    // not run, such as one an earlier check read before it kept to the range.
    if (latest && !usable(this.programRule(h), latest)) return null
    const range = this.ownRange(h)
    if (latest && range && !inNpmRange(latest, range)) return null
    if (problem?.kind === 'too-old') return latest ?? problem.minimum
    if (!latest || !mine?.version) return null
    return compareVersions(latest, mine.version) > 0 ? latest : null
  }

  /**
   * The user's own program, when the manifest says its version does not work; null when it works,
   * its version is not known, or Kettu's own install runs instead.
   */
  private versionWarning(h: Harness): AgentStatus['versionWarning'] {
    const rule = this.programRule(h)
    const version = this.userProgram(h)?.version
    if (!rule || !version || usable(rule, version)) return null
    return {
      version,
      broken: isBroken(rule, version),
      supported: rule.supported ?? null,
      recommended: rule.recommended ?? null,
    }
  }

  /**
   * What an earlier run's update check found, so an update shows without the network, and which
   * version of Kettu's own install runs.
   */
  restoreUpdates(file: AgentUpdatesFile): void {
    for (const [harnessId, entry] of Object.entries(file.agents) as [
      AgentId,
      AgentUpdatesFile['agents'][AgentId],
    ][]) {
      const h = this.harnesses.get(harnessId as HarnessId)
      if (!h || !entry) continue
      h.ran = entry.ran ?? null
      h.stay = entry.stay ?? null
      h.failed = entry.failed ?? null
      h.moved = entry.moved ?? null
      if (this.checksUpdates(h)) {
        // A harness with a target is offered it, never what npm named before.
        h.latest = this.targeted(h) ? null : entry.latest
        h.cliLatest = entry.cli ?? null
        h.checkedAt = entry.checkedAt
        h.attemptedAt = entry.attemptedAt
        h.skipped = entry.skipped ?? null
        h.cliSkipped = entry.skippedCli ?? null
      }
      h.rememberedUpdate = updateJson(h)
      this.emit(this.home(h))
    }
  }

  /** The Registry's listing as last read, so a start offline follows it. */
  restoreRegistry(file: RegistryListingFile): void {
    if (file.agents.length === 0) return
    this.listing = parseRegistry({ agents: file.agents })
    this.listingReadAt = file.readAt
  }

  /** The manifest as last read, verified again, so a start offline follows it. */
  restoreManifest(file: HarnessManifestFile): void {
    if (!file.payload) return
    const result = verifyManifest(file, 0, this.manifestKeys)
    if (!result.ok) {
      this.deps.diagnostics.log('warn', `The kept harness manifest is not used: ${result.reason}`)
      return
    }
    this.readManifest = result.manifest
    this.manifestReadAt = file.readAt
  }

  /**
   * Kettu's own package for it, the user's program, which npm or Homebrew publishes, or Kettu's
   * install of a registry release is checked. A binary harness's archive counts only while it
   * runs, since the user's own program keeps its own updates; before detection, it may.
   */
  private checksUpdates(h: Harness): boolean {
    const { launch, installs } = h.def
    if (launch.kind === 'package' || launch.kind === 'uvx') return true
    if (installs?.npm || installs?.brew || installs?.brewCask || installs?.versionCheck) return true
    return this.targeted(h) && (h.detection === null || !!this.release(h))
  }

  /** Kettu's install of the harness's target release that a start runs; null for the others. */
  private release(h: Harness): { version: string; dir: string | null } | null {
    const detection = h.detection
    if (!this.targeted(h) || detection?.state !== 'available') return null
    return detection.release ?? null
  }

  /** Whether Kettu looks for the agents' newer versions by itself, as by default. */
  private updateChecksOn(): boolean {
    return this.deps.settings().checkAgentUpdates !== false
  }

  /**
   * Starts or stops looking for newer versions, at once: off drops the timers and a check under
   * way, but not one the user started.
   */
  private updateChecksSwitched(): void {
    this.checkedByHand = false
    if (this.updateChecksOn()) {
      if (this.updateChecksScheduled) this.scheduleUpdateChecks()
      if (this.registryReadsScheduled) this.scheduleRegistryReads()
      return
    }
    if (this.updateTimer) clearTimeout(this.updateTimer)
    this.updateTimer = null
    if (this.registryTimer) clearTimeout(this.registryTimer)
    this.registryTimer = null
    if (this.updateCheckAll) return
    this.updateAbort?.abort()
    this.scheduledRead?.abort()
  }

  /**
   * Checks each harness npm publishes once its last check, found or failed, is a day old, but no
   * sooner than a minute after start. Called once the first detection is done, and again after
   * each check.
   */
  scheduleUpdateChecks(): void {
    if (this.stopped) return
    this.updateChecksScheduled = true
    if (this.updateTimer || !this.updateChecksOn()) return
    const harnesses = this.checkable()
    if (harnesses.length === 0) return
    const next = Math.min(...harnesses.map((h) => this.checkDue(h)))
    const delayMs = Math.max(this.timings.updateDelayMs, next - Date.now())
    this.updateTimer = setTimeout(() => {
      this.updateTimer = null
      void this.runUpdateCheck(false).then(() => this.scheduleUpdateChecks())
    }, delayMs)
    this.updateTimer.unref?.()
  }

  /**
   * Reads the Registry's listing a minute after start, so it stays out of startup, then every
   * 6 hours.
   */
  scheduleRegistryReads(delayMs = this.timings.updateDelayMs): void {
    if (this.stopped) return
    this.registryReadsScheduled = true
    if (this.registryTimer || !this.updateChecksOn()) return
    this.registryTimer = setTimeout(() => {
      this.registryTimer = null
      const read = new AbortController()
      this.scheduledRead = read
      void this.readListing(read.signal).then(() => {
        if (this.scheduledRead === read) this.scheduledRead = null
        this.scheduleRegistryReads(this.timings.registryIntervalMs)
      })
    }, delayMs)
    this.registryTimer.unref?.()
  }

  /**
   * Removes the registry's ACP server Kettu once downloaded to read Google Antigravity's plan
   * limits, with its session's record, from Kettu's own folder.
   */
  async removeAntigravityUsageServer(): Promise<void> {
    const folder = path.join(this.deps.adaptersDir, 'antigravity')
    await rm(folder, { recursive: true, force: true }).catch((error: unknown) => {
      const message = (error as Error).message
      this.deps.diagnostics.log('warn', `could not remove ${folder}: ${message}`)
    })
  }

  /**
   * Keeps the plan limits current while agents are in use, since rate-limit events rarely carry
   * the used share: only agents already running with a live session, so none starts or stays up
   * for it.
   */
  startLimitReads(): void {
    if (this.limitsTimer || this.stopped) return
    this.limitsTimer = setInterval(() => {
      const now = Date.now()
      const activeCount = this.hooks.activeSessions ?? this.hooks.liveSessions
      for (const slot of this.slots.values()) {
        const hasActive = !!slot.runtime && activeCount(slot.id) > 0
        const expired = this.usageLimits.hasExpiredLimits(slot, now)
        // 空闲 Antigravity 账号使用一次性子进程读取，不会拉起常驻进程；已有配额缓存一旦过期或陈旧即自动补刷。
        const idleAntigravityDue =
          !hasActive &&
          slot.def.id === 'antigravity' &&
          slot.limits.size > 0 &&
          this.usageLimits.canReadAntigravityInBackground(slot) &&
          (expired || now - slot.limitsReadAt >= IDLE_ANTIGRAVITY_STALE_MS)
        if (!hasActive && !idleAntigravityDue) continue
        if (
          slot.signIn === 'required' ||
          this.deps.isOfficialDisabled?.(slot.id) === true ||
          throughGateway(slot) ||
          this.usageLimits.antigravityHasNoPlan(slot) ||
          claudeWithoutSubscription(slot) ||
          codexWithoutChatGptAuth(slot) ||
          slot.limitsUnsupported ||
          this.usageLimits.isLimitsInBackoff(slot, now, expired)
        ) {
          continue
        }
        if (this.usageLimits.shouldDeferAntigravityUsage(slot)) {
          this.usageLimits.deferAntigravityLimits(slot)
          continue
        }
        const read = () => this.usageLimits.refreshLimits(slot.id, { background: true })
        because('timer', read).catch((error: unknown) => {
          const message = (error as Error).message
          this.deps.diagnostics.log('warn', `${slot.name}: the plan limits read failed: ${message}`)
        })
      }
    }, this.timings.limitsBackgroundMs)
    this.limitsTimer.unref?.()
  }

  /**
   * The harnesses the daily check asks about: a vendor's own package of Kettu's without a target
   * whose npm was found, and those whose user's program is installed in a way that tells its newer
   * versions. The others Kettu installs follow their target.
   */
  private checkable(): Harness[] {
    return [...this.harnesses.values()].filter((h) => {
      const detection = h.detection
      const own = h.def.launch.kind === 'package' && !this.targeted(h)
      if (own && detection?.state === 'available' && detection.adapter?.npm) return true
      return this.canCheckProgram(h)
    })
  }

  /** Whether this host has both a version source and the local tool needed to check `h`'s program. */
  private canCheckProgram(h: Harness): boolean {
    const source = this.programSource(h)
    if (!source) return false
    if (source.kind === 'npm') return !!this.deps.env.nodeProbe().npmPath
    return true
  }

  /**
   * Where the user's own program's newer versions are read, by how it was installed: Homebrew for
   * a formula or cask; the vendor's official HTTP release endpoint for standalone/script installs
   * that publish one; npm for a global install of npm, pnpm, bun or yarn, and for any other
   * program its vendor also publishes on npm, at the vendor's dist-tag when its install names one.
   * Null for one whose install route tells none, such as WinGet's, which gets new versions after
   * npm does.
   */
  private async readClaudeUpdateChannel(h: Harness): Promise<ClaudeUpdateChannel | undefined> {
    if (h.def.id !== 'claude-code') return undefined
    const slot = this.home(h)
    const env = this.startEnv(slot)
    const settings = await this.readClaudeUserSettings(slot, env)
    return claudeUpdateChannel(settings)
  }

  private programSource(
    h: Harness,
    channel?: string,
  ):
    | { kind: 'npm'; package: string; tag?: string }
    | { kind: 'brew'; name: string; cask: boolean }
    | { kind: 'http'; check: ProgramVersionCheck; urls: readonly string[] }
    | null {
    if (!this.userProgram(h)) return null
    const installs = h.def.installs
    const resolvedChannel = channel ?? h.cliChannel ?? undefined
    if (h.cliMethod === 'brew') {
      const caskName = h.cliBrewCask ?? installs?.brewCask
      const name = caskName ?? installs?.brew
      return name ? { kind: 'brew', name, cask: !!caskName } : null
    }
    // WinGet gets new versions after npm does, so npm's would offer an upgrade it cannot make.
    if (h.cliMethod === 'winget') return null
    // Binaries bundled inside a store/desktop app package (such as WindowsApps or macOS `.app`)
    // are updated by that app rather than through Kettu or standalone self-update.
    if (h.cliExternallyManaged) return null
    const httpUrls =
      installs?.versionCheck?.urls(this.deps.platform, process.arch, resolvedChannel) ?? []
    const httpSource =
      installs?.versionCheck && httpUrls.length > 0
        ? ({ kind: 'http', check: installs.versionCheck, urls: httpUrls } as const)
        : null
    if (h.cliMethod === 'script' && httpSource) return httpSource
    const npmPackage = h.cliGlobal ? this.programPackage(h) : (installs?.npm ?? null)
    const npmTag =
      resolvedChannel && resolvedChannel !== 'latest'
        ? resolvedChannel
        : installs?.npm === npmPackage && installs.npmTag
          ? installs.npmTag
          : undefined
    // Package-manager installs (including legacy local npm wrappers like ~/.claude/local) must
    // follow npm rather than falling back to a standalone native binary release endpoint.
    if (
      h.cliMethod === 'npm' ||
      h.cliMethod === 'pnpm' ||
      h.cliMethod === 'bun' ||
      h.cliMethod === 'yarn'
    ) {
      return npmPackage
        ? {
            kind: 'npm',
            package: npmPackage,
            ...(npmTag ? { tag: npmTag } : {}),
          }
        : null
    }
    const hasNpm = !!this.deps.env.nodeProbe().npmPath
    if (npmPackage && (h.cliGlobal || hasNpm || !httpSource)) {
      return {
        kind: 'npm',
        package: npmPackage,
        ...(npmTag ? { tag: npmTag } : {}),
      }
    }
    return httpSource
  }

  private checkDue(h: Harness): number {
    return (h.attemptedAt ?? 0) + this.timings.updateIntervalMs
  }

  /**
   * The user's check (`all`) reads the Registry's listing and asks npm about every harness; the
   * daily one only asks about those due, so one whose check keeps failing waits a day like the
   * others. Never rejects, and a failure keeps the last result. A user's check during a daily one
   * runs after it.
   */
  private runUpdateCheck(all: boolean): Promise<UpdateCheck> {
    if (this.updateCheck && (this.updateCheckAll || !all)) return this.updateCheck
    const before = this.updateCheck
    const run: Promise<UpdateCheck> = (async () => {
      await before
      await this.detectAll()
      if (this.stopped) return { checked: 0, failures: [] }
      const now = Date.now()
      // Re-detect local CLIs before fetching remote versions so upgrades done outside Kettu are
      // reflected instead of comparing against the startup cache.
      if (all) {
        await this.refreshHarnesses([...this.harnesses.values()], true)
      } else {
        const due = this.checkable().filter((h) => this.checkDue(h) <= now)
        if (due.length > 0) await this.refreshHarnesses(due, true)
      }
      if (this.stopped || (!all && !this.updateChecksOn())) return { checked: 0, failures: [] }
      const abort = new AbortController()
      this.updateAbort = abort
      const harnesses = this.checkable().filter((h) => all || this.checkDue(h) <= now)
      const [listing, ...results] = await Promise.all([
        all ? this.readListing(abort.signal) : null,
        ...harnesses.map((h) => this.checkHarness(h, abort.signal)),
      ])
      const failures = [...results, ...(all ? [listing] : [])].filter((r) => r !== null)
      return { checked: harnesses.length + (all ? 1 : 0), failures }
    })().finally(() => {
      if (this.updateCheck !== run) return
      this.updateCheck = null
      this.updateCheckAll = false
      this.updateAbort = null
    })
    this.updateCheck = run
    this.updateCheckAll = all
    return run
  }

  private readRegistry(signal?: AbortSignal): Promise<RegistryAgents> {
    return (this.deps.fetchRegistry ?? fetchRegistry)({
      timeoutMs: this.timings.updateViewMs,
      fetch: this.network.fetch,
      ...(signal ? { signal } : {}),
    })
  }

  /**
   * Reads the Registry's listing and the manifest and keeps them, then moves each harness to its
   * target. Never rejects: resolves to why the Registry's read failed, in the user's terms, or
   * null; a failure keeps what was read last, and the manifest's only shows in the log.
   */
  private readListing(signal?: AbortSignal): Promise<string | null> {
    this.listingRead ??= (async () => {
      const [failure, manifest] = await Promise.all([
        this.readRegistryListing(signal),
        this.readManifestNow(signal),
      ])
      if ((failure === null || manifest) && !this.stopped) await this.followTargets()
      return failure
    })().finally(() => {
      this.listingRead = null
    })
    return this.listingRead
  }

  /** Reads the Registry's listing and keeps it; resolves to why it failed, or null. */
  private async readRegistryListing(signal?: AbortSignal): Promise<string | null> {
    let agents: RegistryAgents
    try {
      agents = await this.readRegistry(signal)
    } catch (error) {
      const message = (error as Error).message
      this.deps.diagnostics.log('warn', `The ACP Registry could not be read: ${message}`)
      return message
    }
    this.listing = agents
    this.listingReadAt = Date.now()
    this.deps.rememberRegistry?.({
      version: 1,
      readAt: this.listingReadAt,
      agents: listingEntries(agents),
    })
    return null
  }

  /**
   * Reads the manifest from the download service and keeps it, unless the service is not to be
   * asked. One whose signature does not hold, or whose sequence is older than the one in force, is
   * left. Resolves to whether the manifest changed.
   */
  private async readManifestNow(signal?: AbortSignal): Promise<boolean> {
    if (!this.deps.settings().downloadService) return false
    const { diagnostics } = this.deps
    let body: string
    try {
      body = await (this.deps.fetchManifest ?? fetchManifest)({
        timeoutMs: this.timings.updateViewMs,
        fetch: this.network.fetch,
        ...(signal ? { signal } : {}),
        ...(this.deps.userAgent ? { userAgent: this.deps.userAgent } : {}),
      })
    } catch (error) {
      diagnostics.log('warn', `The harness manifest could not be read: ${(error as Error).message}`)
      return false
    }
    const before = this.readManifest
    const floor = Math.max(before?.sequence ?? 0, this.bundledManifest?.sequence ?? 0)
    const result = parseManifest(body, floor, this.manifestKeys)
    if (!result.ok) {
      diagnostics.log('warn', `The harness manifest is not used: ${result.reason}`)
      return false
    }
    this.readManifest = result.manifest
    this.manifestReadAt = Date.now()
    this.deps.rememberManifest?.({ version: 1, readAt: this.manifestReadAt, ...result.signed })
    if (before?.sequence === result.manifest.sequence) return false
    diagnostics.log('info', `Harness manifest ${result.manifest.sequence} is in force`)
    return true
  }

  /** Why moving from `from` to the harness's target was right, for its page. */
  private moveReason(h: Harness, from: string): VersionMoveReason {
    if (!usable(this.rule(h), from)) return 'broken'
    return this.target(h)?.source ?? 'bundled'
  }

  /**
   * A move automatic updates made, now; `withdrawn` when it went to an older version. One that
   * finishes a withdrawal, such as installing the target after a start ran an older install in
   * its place, is told from the version withdrawn.
   */
  private movedTo(h: Harness, from: string, to: string): Move {
    const before = h.moved
    const finishes =
      !!before?.withdrawn && sameVersion(before.to, from) && compareVersions(to, before.from) < 0
    const start = finishes && before ? before.from : from
    return {
      from: start,
      to,
      at: Date.now(),
      withdrawn: compareVersions(to, start) < 0,
      reason: this.moveReason(h, start),
    }
  }

  /**
   * Notes the move the first detection made from the version that ran last, such as one a new
   * release's bundled version or the kept manifest withdrew, so its page says why it changed.
   */
  private noteStartMoves(): void {
    for (const h of this.harnesses.values()) {
      const ran = h.ran
      const now = this.ownVersion(h)
      if (!ran || !now || sameVersion(now, ran) || !this.automatic(h)) continue
      if (h.moved && sameVersion(h.moved.from, ran) && sameVersion(h.moved.to, now)) continue
      h.moved = this.movedTo(h, ran, now)
      this.emit(this.home(h))
    }
  }

  /**
   * Asks npm which CLI the target's SDK runs, for a harness whose SDK pins its CLI, once per
   * target version; a failure is tried again at the next read.
   */
  private async learnTargetCli(h: Harness, signal?: AbortSignal): Promise<void> {
    const { launch } = h.def
    const source = CLI_VERSION_SOURCES[h.def.id]
    const target = this.target(h)
    if (!h.def.cli?.pinsVersion || !source || launch.kind !== 'package') return
    if (target?.kind !== 'package') return
    if (h.targetCli && sameVersion(h.targetCli.version, target.version)) return
    const detection = h.detection
    const npm =
      (detection?.state === 'available' ? detection.adapter?.npm : null) ??
      this.deps.env.nodeProbe().npmPath
    if (!npm) return
    try {
      const found = await (this.deps.fetchLatest ?? fetchLatest)({
        npm,
        env: await this.network.toolEnv(h.def.id),
        platform: this.deps.platform,
        cwd: os.homedir(),
        timeoutMs: this.timings.updateViewMs,
        ...(signal ? { signal } : {}),
        package: launch.package,
        range: target.version,
        cli: source,
      })
      h.targetCli = { version: target.version, cli: found.cliVersion }
      if (found.unpackedSize) h.sizes.set(found.adapterVersion, found.unpackedSize)
    } catch (error) {
      const message = (error as Error).message
      this.deps.diagnostics.log(
        'warn',
        `${h.def.name}: the CLI ${target.version} needs was not found: ${message}`,
      )
    }
  }

  /**
   * Moves each harness Kettu installs to its target from its next start: at once when that version
   * is installed, as the one before it is after a withdrawal, else once its automatic update has
   * installed it. A version that failed to start is tried again only once the target moved on
   * from it. The others show what the manifest says of the user's own program.
   */
  private async followTargets(): Promise<void> {
    const { diagnostics, platform } = this.deps
    const following = [...this.harnesses.values()].filter((h) => installsOwn(h.def))
    await Promise.all(
      following.map(async (h) => {
        const target = this.target(h)
        if (h.failed && (!target || compareVersions(h.failed.version, target.version) !== 0)) {
          h.failed = null
        }
        const before = this.ownVersion(h)
        if (before && this.listing && followsRegistry(h.def)) {
          const listed = listedRelease(h.def, this.listing, platform, process.arch)
          if ('reason' in listed) {
            diagnostics.log(
              'info',
              `${h.def.name}: the registry's version is not used: ${listed.reason}`,
            )
          }
        }
        if (this.updateChecksOn() || this.updateCheckAll) await this.learnTargetCli(h)
        await this.detect(h)
        const after = this.ownVersion(h)
        if (before && after && before !== after && this.automatic(h)) {
          h.moved = this.movedTo(h, before, after)
          this.emit(this.home(h))
        }
        // An install takes minutes, which a check waiting on this read does not wait for.
        void this.autoUpdate(h)
      }),
    )
    this.emitAll()
  }

  /**
   * Installs the target beside the install a start runs, in the background, for a harness with a
   * target, automatic updates on and at least one agent; the next start runs it, and running
   * sessions keep theirs. An SDK waits until the user's CLI runs it. A failure leaves the current
   * install as it was, to try again at the next read.
   */
  private async autoUpdate(h: Harness): Promise<void> {
    if (this.stopped || h.autoRun || !this.automatic(h)) return
    if (!this.agentsOf(h).some((slot) => this.has(slot.id))) return
    const running = this.ownVersion(h)
    const target = this.target(h)
    if (!running || !target || compareVersions(target.version, running) === 0) return
    if (h.failed && compareVersions(h.failed.version, target.version) === 0) return
    if (this.cliFits(h, target.version) !== true) return
    const { diagnostics } = this.deps
    const note = (message: string): void => {
      if (h.autoNote === message) return
      h.autoNote = message
      diagnostics.log('info', `${h.def.name}: ${message}`)
    }
    // An update is checked against the hash the registry gives, which a first install may lack.
    if (unhashed(target)) {
      note(`${target.version} is not installed by itself: the registry gives no SHA-256 for it`)
      return
    }
    const installing = this.agentsOf(h).some((slot) => slot.state === 'installing')
    if (h.task?.state === 'running' || h.installing || h.packageInstall || installing) return
    // Installed but not run, such as one the user's CLI cannot run: installing it again would not.
    if (await this.hasInstall(h, target.version)) return
    const abort = new AbortController()
    h.autoAbort = abort
    const run = (async () => {
      diagnostics.event(h.def.id, 'auto update', `${running} to ${target.version}`)
      try {
        await this.installTarget(h, target, abort.signal, (text) =>
          diagnostics.stderr(h.def.id, text),
        )
        h.moved = this.movedTo(h, running, target.version)
        h.autoNote = null
        await this.detect(h)
      } catch (error) {
        if (abort.signal.aborted) return
        note(`the automatic update to ${target.version} failed: ${(error as Error).message}`)
      }
    })()
    h.autoRun = run
    try {
      await run
    } finally {
      h.autoRun = null
      h.autoAbort = null
      this.emit(this.home(h))
    }
  }

  /** Stops an automatic update that runs, before something else changes the harness's installs. */
  private async stopAutoUpdate(h: Harness, reason?: unknown): Promise<void> {
    h.autoAbort?.abort(reason)
    await h.autoRun
  }

  private async checkHarness(h: Harness, signal: AbortSignal): Promise<string | null> {
    const { launch } = h.def
    const { platform } = this.deps
    const detection = h.detection
    const npm =
      (detection?.state === 'available' ? detection.adapter?.npm : null) ??
      this.deps.env.nodeProbe().npmPath
    const env = await this.network.toolEnv(h.def.id)
    const channel = await this.readClaudeUpdateChannel(h)
    h.cliChannel = channel ?? null
    const source = this.programSource(h, channel)
    const brew =
      source?.kind === 'brew' ? await findCommand('brew', commandLookup(platform, env)) : null
    const ownPackage = launch.kind === 'package' && !this.targeted(h) && !!npm
    if (!ownPackage && !(source?.kind === 'npm' && npm) && !brew && source?.kind !== 'http') {
      return null
    }
    const shared = {
      env,
      platform,
      cwd: os.homedir(),
      timeoutMs: this.timings.updateViewMs,
      signal,
    }
    const fetch = this.deps.fetchLatest ?? fetchLatest
    const range = this.ownRange(h)
    const readCli = async (): Promise<string | null> => {
      if (source?.kind === 'npm' && npm) {
        const words = {
          npm,
          package: source.package,
          ...(range ? { range } : {}),
          ...(source.tag ? { tag: source.tag } : {}),
          cli: null,
        }
        return (await fetch({ ...shared, ...words })).adapterVersion
      }
      if (source?.kind === 'brew' && brew) {
        return fetchBrewLatest({
          ...shared,
          brew,
          name: source.name,
          cask: source.cask,
          ...(this.deps.runProgram ? { run: this.deps.runProgram } : {}),
        })
      }
      if (source?.kind === 'http') {
        return (this.deps.fetchProgramLatest ?? fetchProgramLatest)({
          name: h.def.name,
          urls: source.urls,
          parse: source.check.parse,
          timeoutMs: this.timings.updateViewMs,
          signal,
          fetch: this.network.fetchFor(h.def.id),
        })
      }
      return null
    }
    try {
      const [latest, cli] = await Promise.all([
        launch.kind === 'package' && !this.targeted(h) && npm
          ? fetch({
              ...shared,
              npm,
              package: launch.package,
              ...(launch.updates ? { range: launch.updates } : {}),
              cli: CLI_VERSION_SOURCES[h.def.id] ?? null,
            })
          : null,
        readCli(),
      ])
      if (latest) {
        const { unpackedSize, ...update } = latest
        h.latest = update
        if (unpackedSize) h.sizes.set(update.adapterVersion, unpackedSize)
      }
      if (cli) h.cliLatest = cli
      h.checkedAt = Date.now()
      h.attemptedAt = h.checkedAt
      const found = [
        latest
          ? `${latest.adapterVersion}${latest.cliVersion ? `, CLI ${latest.cliVersion}` : ''}`
          : '',
        cli && source
          ? `${source.kind === 'brew' ? source.name : source.kind === 'npm' ? source.package : h.def.id} ${cli}`
          : '',
      ]
      this.deps.diagnostics.event(h.def.id, 'update check', found.filter(Boolean).join('; '))
      this.emit(this.home(h))
      return null
    } catch (error) {
      const message = (error as Error).message
      if (signal.aborted) return message
      this.deps.diagnostics.log('warn', `${h.def.name}: the update check failed: ${message}`)
      h.attemptedAt = Date.now()
      this.emit(this.home(h))
      return message
    }
  }

  /** The user's check: resolves with the statuses, or rejects when no harness could be checked. */
  async checkUpdates(): Promise<AgentStatus[]> {
    const { checked, failures } = await this.runUpdateCheck(true)
    if (!this.checkedByHand && !this.updateChecksOn()) {
      this.checkedByHand = true
      this.emitAll()
    }
    if (checked === 0) throw new HostError('agent_unavailable', t('agent.update.noNpm'))
    if (failures.length === checked) {
      throw new HostError('agent_error', t('agent.update.checkFailed', { reason: failures[0] }))
    }
    return this.statuses()
  }

  /**
   * Installs the update on offer beside the install that runs now, which keeps running; a start
   * after it runs the new one. Resolves when done or cancelled; a failure leaves the old install
   * as it was.
   */
  async update(agentId: AgentId): Promise<void> {
    const { h } = this.slot(agentId)
    const { launch } = h.def
    await this.detectAll()
    if (this.targeted(h)) return this.updateToTarget(h)
    if (launch.kind !== 'package') {
      throw invalidParams(t('detect.notInstalledByKettu', { agent: h.def.name }))
    }
    const update = this.updateOf(h)
    if (!update) throw invalidParams(t('agent.update.none', { agent: h.def.name }))
    this.assertNoInstall(h)
    const command = this.packageUpdateCommand(h, update)
    await this.runTask(
      h,
      'update',
      command,
      (signal, onOutput) => this.installUpdate(h, update, signal, onOutput),
      (message) => t('agent.updateFailed', { agent: h.def.name, message }),
    )
  }

  /**
   * Moves a harness that follows the Registry, with automatic updates off, to its target: installs
   * it beside the install that runs, or takes the one already there, as the version before is
   * after a withdrawal. A start after it runs the target; a failure leaves the current one.
   */
  private async updateToTarget(h: Harness): Promise<void> {
    const agent = h.def.name
    const target = this.target(h)
    if (!target || !this.updateOf(h)) throw invalidParams(t('agent.update.none', { agent }))
    this.assertNoInstall(h)
    const chosen = async (): Promise<void> => {
      h.stay = target.version
      h.skipped = null
      await this.detect(h)
    }
    if (await this.hasInstall(h, target.version)) return chosen()
    await this.runTask(
      h,
      'update',
      this.targetCommand(h, target),
      async (signal, onOutput) => {
        await this.installTarget(h, target, signal, onOutput)
        await chosen()
      },
      (message) => t('agent.updateFailed', { agent, message }),
    )
  }

  /** Whether Kettu's own install of `version` is on disk already, such as the one kept before. */
  private async hasInstall(h: Harness, version: string): Promise<boolean> {
    const { launch, id } = h.def
    const root = this.deps.adaptersDir
    const versions =
      launch.kind === 'package'
        ? (await listInstalled(root, id, launch.package)).map((install) => install.version)
        : launch.kind === 'uvx'
          ? [h.ran, await readUvxVersion(root, id)]
          : (await listArchiveInstalls(root, id)).map((install) => install.version)
    return versions.some((found) => !!found && compareVersions(found, version) === 0)
  }

  /** What installing a target runs, as the page shows it. */
  private targetCommand(h: Harness, target: TargetRelease): string {
    switch (target.kind) {
      case 'package':
        return this.packageUpdateCommand(h, { adapterVersion: target.version, cliVersion: null })
      case 'archive':
        return target.entry.url
      case 'uvx': {
        const { launch } = h.def
        if (launch.kind !== 'uvx') return ''
        const args = uvxFetchArgs(launch.package, target.version, launch.with)
        return formatCommand({ command: 'uvx', args }, this.deps.platform)
      }
    }
  }

  /**
   * Installs a target beside the install a start runs, by the harness's own route: npm for a
   * package, the archive checked by the hash the registry gives, or uv's cache for a uvx package,
   * which is recorded only once uv has fetched it. The caller detects again so a start runs it.
   */
  private async installTarget(
    h: Harness,
    target: TargetRelease,
    signal: AbortSignal,
    onOutput: (text: string) => void,
  ): Promise<void> {
    const { platform, diagnostics } = this.deps
    const { launch } = h.def
    const agent = h.def.name
    const harnessId = h.def.id
    const started = Date.now()
    const timeoutMs = this.timings.installMs
    switch (target.kind) {
      case 'package': {
        const adapter = h.detection?.state === 'available' ? h.detection.adapter : null
        if (launch.kind !== 'package' || !adapter?.npm) {
          throw new HostError(
            'agent_unavailable',
            t('detect.npmMissing', { agent, hint: t(h.def.install.hint) }),
          )
        }
        diagnostics.event(harnessId, 'update', `${launch.package}@${target.version}`)
        await (this.deps.install ?? installAdapter)({
          root: this.deps.adaptersDir,
          agentId: harnessId,
          package: launch.package,
          version: target.version,
          npm: adapter.npm,
          nodeVersion: adapter.nodeVersion,
          platform,
          env: await this.network.toolEnv(harnessId),
          timeoutMs,
          signal,
          onOutput,
          alongside: true,
          ...(h.def.cli ? { withoutCli: true } : {}),
        })
        break
      }
      case 'archive': {
        const { entry } = target
        diagnostics.event(harnessId, 'update', `${target.version} from ${entry.url}`)
        const installed = await (this.deps.installArchive ?? installArchive)({
          root: this.deps.adaptersDir,
          agentId: harnessId,
          version: target.version,
          url: entry.url,
          ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
          cmd: entry.cmd,
          ...(entry.args ? { args: entry.args } : {}),
          ...(entry.bare ? { bare: true as const } : {}),
          platform,
          env: await this.network.toolEnv(harnessId),
          fetch: this.network.fetchFor(harnessId),
          timeoutMs,
          signal,
          onOutput,
        })
        // One whose program cannot run goes, and the version before it runs on.
        const program = programPath(installed.dir, installed.cmd, platform)
        if (!(await isExecutableFile(program, platform))) {
          await removeTree(installed.dir)
          throw new Error(t('agent.binaryInstall.incomplete', { agent }))
        }
        // As on a first install, a file the registry gives no hash for keeps the one measured.
        if (!entry.sha256) {
          diagnostics.log(
            'warn',
            `${entry.url} has no SHA-256 in the registry; installed the file with ${installed.sha256}.`,
          )
        }
        break
      }
      case 'uvx': {
        const uvx = h.detection?.state === 'available' ? h.detection.spec?.command : null
        if (!uvx || launch.kind !== 'uvx') throw invalidParams(t('agent.update.none', { agent }))
        const args = uvxFetchArgs(launch.package, target.version, launch.with)
        diagnostics.event(harnessId, 'update', formatCommand({ command: 'uvx', args }, platform))
        const result = await (this.deps.runProgram ?? runProgram)({
          program: uvx,
          args,
          cwd: os.homedir(),
          env: await this.network.toolEnv(harnessId),
          platform,
          timeoutMs,
          signal,
          onOutput,
        })
        const problem = programFailure('uvx', result, timeoutMs)
        if (problem) throw new Error(problem)
        await writeUvxVersion(this.deps.adaptersDir, harnessId, target.version)
        break
      }
    }
    diagnostics.event(harnessId, 'updated', `${target.version} in ${Date.now() - started} ms`)
  }

  private packageUpdateCommand(h: Harness, update: AgentUpdate): string {
    const { launch } = h.def
    const adapter = h.detection?.state === 'available' ? h.detection.adapter : null
    if (launch.kind !== 'package' || !adapter?.npm) return ''
    const [, ...flags] = h.def.cli ? [...NPM_INSTALL_ARGS, OMIT_CLI_ARG] : NPM_INSTALL_ARGS
    return formatCommand(
      {
        command: adapter.npm,
        args: ['install', `${launch.package}@${update.adapterVersion}`, ...flags],
      },
      this.deps.platform,
    )
  }

  /** Installs a vendor package's update beside the running install. */
  private async installUpdate(
    h: Harness,
    update: AgentUpdate,
    signal: AbortSignal,
    onOutput: (text: string) => void,
  ): Promise<void> {
    const { launch } = h.def
    const adapter = h.detection?.state === 'available' ? h.detection.adapter : null
    const npm = adapter?.npm
    if (launch.kind !== 'package' || !adapter || !npm) {
      throw new HostError(
        'agent_unavailable',
        t('detect.npmMissing', { agent: h.def.name, hint: t(h.def.install.hint) }),
      )
    }
    const { platform, diagnostics } = this.deps
    const harnessId = h.def.id
    const version = update.adapterVersion
    const started = Date.now()
    diagnostics.event(harnessId, 'update', `${launch.package}@${version}`)
    const installed = await (this.deps.install ?? installAdapter)({
      root: this.deps.adaptersDir,
      agentId: harnessId,
      package: launch.package,
      version,
      npm,
      nodeVersion: adapter.nodeVersion,
      platform,
      env: await this.network.toolEnv(harnessId),
      timeoutMs: this.timings.installMs,
      signal,
      onOutput,
      alongside: true,
      ...(h.def.cli ? { withoutCli: true } : {}),
    })
    diagnostics.event(harnessId, 'updated', `${installed.version} in ${Date.now() - started} ms`)
    await this.detect(h)
    h.skipped = null
    // A fresh install can take another CLI than the check foresaw; what it took is the latest.
    if (this.updateOf(h)) {
      h.latest = { adapterVersion: installed.version, cliVersion: h.installedCli }
    }
  }

  /**
   * Updates the user's own program the way it was installed: its own update command or the
   * install script again, `brew upgrade`, `winget upgrade` or `npm install -g`. For Claude Code the
   * SDK then moves to the version that matches, when one is on offer.
   */
  async updateCli(agentId: AgentId): Promise<void> {
    const { h } = this.slot(agentId)
    await this.detectAll()
    // Detection can change while the plan is built or account processes are stopping.
    const target = openCodeUpdateTarget(h)
    const plan = await this.cliUpdatePlan(h)
    if (!plan || (!plan.run && !plan.manifest)) {
      throw invalidParams(
        plan
          ? t('agent.binaryInstall.unavailable', { command: plan.command })
          : t('agent.update.none', { agent: h.def.name }),
      )
    }
    this.assertNoInstall(h)
    const { platform, diagnostics } = this.deps
    const timeoutMs = this.timings.installMs
    const wasAvailable = h.detection?.state === 'available'
    const reinstall = programBroken(h)
    const versionBefore = this.userProgram(h)?.version ?? null
    const verifyAfterUpdate = (): void => {
      if ((wasAvailable || reinstall) && h.detection?.state !== 'available') {
        throw new Error(
          h.detection?.detail ?? t('agent.binaryInstall.incomplete', { agent: h.def.name }),
        )
      }
    }
    const settleCliUpdate = (): void => {
      const versionAfter = this.userProgram(h)?.version ?? null
      const remaining = this.cliUpdateVersion(h)
      // When the update command succeeds (exit 0) but the detected CLI version did not advance
      // (for example, the CLI's own update channel is already up to date behind a newer dist-tag),
      // skip this offered version so the update banner converges instead of looping endlessly.
      if (
        remaining &&
        versionBefore &&
        versionAfter &&
        compareVersions(versionAfter, versionBefore) <= 0
      ) {
        h.cliSkipped = remaining
        diagnostics.event(
          h.def.id,
          'update unchanged',
          `${versionAfter} (skipping offered ${remaining})`,
        )
        return
      }
      h.cliSkipped = null
    }
    if (plan.manifest) {
      const { spec, targetPath } = plan.manifest
      await this.runTask(
        h,
        'update',
        plan.command,
        async (signal, onOutput) => {
          if (platform === 'win32') {
            await this.stopRunningForWindowsCliUpdate(h, target, signal)
            if (signal.aborted) return
          }
          diagnostics.event(h.def.id, 'update', plan.command)
          await (this.deps.installManifestBinary ?? installManifestBinary)({
            name: h.def.name,
            spec,
            targetPath,
            platform,
            env: await this.network.toolEnv(h.def.id),
            timeoutMs,
            signal,
            fetch: this.network.fetchFor(h.def.id),
            onOutput,
          })
          await this.refreshHarnesses([h], true)
          verifyAfterUpdate()
          settleCliUpdate()
        },
        (message) => t('agent.updateFailed', { agent: h.def.name, message }),
        h.cliMethod,
      )
      return
    }
    const run = plan.run!
    await this.runTask(
      h,
      'update',
      plan.command,
      async (signal, onOutput) => {
        if (platform === 'win32') {
          await this.stopRunningForWindowsCliUpdate(h, target, signal)
          if (signal.aborted) return
        }
        diagnostics.event(h.def.id, 'update', plan.command)
        const result = await (this.deps.runProgram ?? runProgram)({
          program: run.program,
          args: run.args,
          cwd: os.homedir(),
          env: { ...(await this.network.toolEnv(h.def.id)), ...run.env },
          platform,
          timeoutMs,
          signal,
          onOutput,
        })
        const name = path.basename(run.program).replace(/\.(?:cmd|exe)$/i, '')
        const failure =
          programFailure(name, result, timeoutMs) ?? printedFailure(plan, result.output.toString())
        if (failure) throw new Error(failure)
        await this.refreshHarnesses([h], true)
        verifyAfterUpdate()
        settleCliUpdate()
        const update = this.updateOf(h)
        if (update && h.def.cli && !this.stopped && !this.targeted(h)) {
          await this.installUpdate(h, update, signal, onOutput)
        }
      },
      (message) => t('agent.updateFailed', { agent: h.def.name, message }),
      h.cliMethod,
    )
    // An SDK target that waited for a newer CLI may run on this one.
    if (this.targeted(h)) void this.autoUpdate(h)
  }

  /**
   * Windows locks running `.exe` images and loaded DLLs, so updating a CLI in place (especially
   * via `npm install -g`, which deletes unlocked sibling binaries and silently drops locked
   * optional platform packages) while Kettu holds its process open corrupts the install. Release
   * idle/prepared sessions and stop any running processes for `h` first; refuse while active
   * sessions still hold the process.
   */
  private async stopRunningForWindowsCliUpdate(
    h: Harness,
    target = openCodeUpdateTarget(h),
    signal?: AbortSignal,
  ): Promise<void> {
    const agents = this.agentsOf(h)
    const accounts = new Set(this.accountServers.values())
    const hasRunning = agents.some((slot) =>
      Boolean(
        slot.launched ||
        slot.starting ||
        slot.stopping ||
        accounts.has(slot) ||
        this.givenUpRuns(slot),
      ),
    )
    if (hasRunning) {
      if (agents.some((slot) => busySessionCount(slot, this.hooks) > 0)) {
        throw new HostError('busy', t('agent.closeSessionsFirst', { agent: h.def.name }))
      }
      for (const slot of agents) {
        if (this.hooks.liveSessions(slot.id) > 0) {
          await this.hooks.accountChanged(slot.id)
        }
        if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
          await this.hooks.dropPrepared(slot.id)
        }
      }
      if (this.liveSessionsOf(h) > 0) {
        throw new HostError('busy', t('agent.closeSessionsFirst', { agent: h.def.name }))
      }
    }
    if (signal?.aborted) return
    cancelOpenCodeAccounts(agents)
    if (hasRunning) {
      await this.stopAutoUpdate(h)
      await Promise.all(agents.map((slot) => this.stopProcess(slot)))
    }
    await this.stopAccountServers(agents)
    if (agents.some((slot) => this.givenUpRuns(slot))) {
      throw new HostError('busy', t('agent.stillRunning', { agent: h.def.name }))
    }
    await waitForOpenCodeRelease(agents, this.deps.platform, target, signal)
  }

  /** The update the user's program takes, the way it was installed; null when that is unknown. */
  private async cliUpdatePlan(h: Harness): Promise<UpdatePlan | null> {
    // Custom launchers/wrappers and store/desktop-app-bundled CLIs must never run CLI self-updates.
    // The updater of a program another manager installed would put a second copy beside it.
    if (h.detection?.cliCustomLauncher || h.cliExternallyManaged || h.cliOtherManager) return null
    const mine = this.userProgram(h)
    const { cliMethod: method, cliGlobal: global, cliBrewCask } = h
    const reinstall = programBroken(h)
    // Without a version there is none to keep to a range the harness needs.
    if (!mine || (reinstall && this.ownRange(h))) return null
    const installs = { ...h.def.installs }
    installs.npm ??= this.programPackage(h) ?? undefined
    const channel = await this.readClaudeUpdateChannel(h)
    h.cliChannel = channel ?? null
    if (channel && channel !== 'latest' && installs.npm === h.def.installs?.npm) {
      installs.npmTag = channel
    }
    const platform = this.deps.platform
    if (
      h.cliLatest !== null &&
      mine.version &&
      h.detection?.cli?.problem?.kind !== 'too-old' &&
      compareVersions(h.cliLatest, mine.version) <= 0
    ) {
      return null
    }
    const targetVersion = this.cliUpdateVersion(h)
    // Pin only a remotely confirmed target version strictly newer than the installed binary so
    // native self-updates never downgrade or pin a too-old minimum floor.
    const pinnedVersion =
      targetVersion &&
      h.cliLatest !== null &&
      targetVersion === h.cliLatest &&
      (!mine.version || compareVersions(targetVersion, mine.version) > 0)
        ? targetVersion
        : null
    if (method) {
      // A copy npm installed outside a global prefix, such as into a project, is not what
      // `npm install -g` updates. Claude Code's legacy `~/.claude/local` wrapper updates itself
      // via `claude update`.
      if (method === 'npm' && !global?.dir) {
        if (
          h.def.id === 'claude-code' &&
          platform !== 'win32' &&
          isLegacyClaudeLocalPath(mine.path, os.homedir(), platform)
        ) {
          return selfUpdatePlan(installs, mine.path, platform, false)
        }
        return null
      }
      // pnpm's own store alone does not say which global dir runs it.
      if (method === 'pnpm' && !global?.dir) return null
      // Within a range, or for a native CLI with version-pinned self-update, pass the exact target
      // version so execution aligns with detection.
      const version = this.ownRange(h)
        ? targetVersion
        : method === 'script' && installs.selfUpdateVersion
          ? pinnedVersion
          : null
      const env = this.deps.env.agentEnv()
      const scripted =
        method === 'script'
          ? await this.scriptRegions.installsFor(installs, mine.path, {
              platform,
              env,
              home: os.homedir(),
              fetch: this.network.fetchFor(h.def.id),
            })
          : installs
      const plan = await updatePlan(scripted, method, {
        platform,
        env,
        reinstall,
        npm: this.deps.env.nodeProbe().npmPath,
        isExecutable: (file) => isExecutableFile(file, platform),
        program: mine.path,
        npmPrefix: method === 'npm' ? (global?.dir ?? null) : null,
        globalDir: method === 'npm' ? null : (global?.dir ?? null),
        brewCask: method === 'brew' ? cliBrewCask : null,
        ...(version ? { version } : {}),
      })
      if (plan) return plan
    }
    if (reinstall) return null
    if (method === null) {
      // Standalone CLIs (like `agy`, `codex`, `claude`, `pi`) that live outside a package manager
      // store can self-update in place from custom paths.
      const selfPlan = selfUpdatePlan(installs, mine.path, platform, true, pinnedVersion)
      if (selfPlan) return selfPlan
    }
    const manifestSpec = installs.manifestUpdate
    if (manifestSpec && (method === null || method === 'script')) {
      const selfPlan = selfUpdatePlan(installs, mine.path, platform, method === null, pinnedVersion)
      if (selfPlan) return selfPlan
      const manifestUrl = manifestSpec.urls(platform, process.arch)[0]
      if (manifestUrl) {
        return {
          command: manifestUpdateCommand(manifestUrl, mine.path),
          run: null,
          manifest: { spec: manifestSpec, targetPath: mine.path },
        }
      }
    }
    return null
  }

  /**
   * Skips the harness's current update in the sidebar's notice, until a newer adapter or CLI is
   * found. Installing an update clears the skip.
   */
  async skipUpdate(agentId: AgentId): Promise<void> {
    const { h } = this.slot(agentId)
    const update = this.updateOf(h)
    const cli = this.cliUpdateVersion(h)
    // The update can be gone by the time the click arrives, as when it installed meanwhile.
    if (!update && !cli) return
    if (update) h.skipped = update
    if (cli) h.cliSkipped = cli
    this.emit(this.home(h))
  }

  /** Offers the harness's skipped update again, as Undo in the sidebar's list does. */
  async unskipUpdate(agentId: AgentId): Promise<void> {
    const { h } = this.slot(agentId)
    if (!h.skipped && !h.cliSkipped) return
    h.skipped = null
    h.cliSkipped = null
    this.emit(this.home(h))
  }

  /**
   * Installs a harness that is missing: the user's own program by one of its routes, or a package
   * harness's pinned adapter now, without starting it. A package harness's vendor route, when one
   * is picked, installs the user's own program, which then runs in place of Kettu's. Resolves when
   * done or cancelled.
   */
  async install(agentId: AgentId, method?: AgentInstallMethod['id']): Promise<void> {
    const { h } = this.slot(agentId)
    await this.detectAll()
    // The user's program an SDK runs is installed first; one found too old is updated instead.
    const cliMissing = h.detection?.state === 'not-installed' && !h.detection.cli
    if (h.def.cli && h.def.launch.kind === 'package' && cliMissing) {
      return this.installProgram(h, method)
    }
    switch (h.def.launch.kind) {
      case 'package':
        return method && h.def.installs && !h.def.cli
          ? this.installProgram(h, method)
          : this.installNow(h)
      case 'binary':
        return this.installProgram(h, method)
      case 'uvx':
        return this.installUvx(h)
      case 'node-script':
        throw invalidParams(t('detect.notInstalledByKettu', { agent: h.def.name }))
    }
  }

  /**
   * What each way of installing the harness brings, for the install window: Kettu's own copy of
   * its npm or uvx package first, then its vendor's routes and the Registry's archive.
   */
  async installOffer(agentId: AgentId): Promise<InstallOffer> {
    const { h } = this.slot(agentId)
    await this.detectAll()
    const { def } = h
    const { launch } = def
    const { platform } = this.deps
    const node = this.deps.env.nodeProbe()
    const env = this.deps.env.agentEnv()
    // Claude Code's SDK installs on its first start, beside the user's own `claude`.
    const ownPackage = (launch.kind === 'package' && !def.cli) || launch.kind === 'uvx'
    const version = ownPackage ? (this.versionChoice(h)?.wanted ?? null) : null
    const copy = version ? { version, bytes: h.sizes.get(version) ?? null } : null
    const npmRoute = h.installPlans.some((plan) => plan.id === 'npm')
    const packages = [
      ...(copy && launch.kind === 'package' ? [launch.package] : []),
      ...(npmRoute && def.installs?.npm ? [def.installs.npm] : []),
    ]
    const [npm, uvx] = await Promise.all([
      packages.length > 0 ? this.npmConfig(h, node.npmPath, npmConfigKeys(packages), env) : null,
      launch.kind === 'uvx' ? findCommand('uvx', commandLookup(platform, env)) : null,
    ])
    let uvVersion: string | null = null
    if (uvx && def.requiresUv) {
      const asked = await this.askVersion(uvx, env)
      if ('version' in asked) uvVersion = asked.version
    }
    return installOffer({
      def,
      platform,
      home: os.homedir(),
      root: this.deps.adaptersDir,
      plans: h.installPlans,
      copy,
      node,
      uv: { found: !!uvx, version: uvVersion },
      npm,
    })
  }

  /** `npm config get` of these keys, asked once until the next redetect; null when npm fails. */
  private npmConfig(
    h: Harness,
    npm: string | null,
    keys: string[],
    env: Env,
  ): Promise<NpmConfig | null> {
    if (!npm) return Promise.resolve(null)
    const key = `${h.def.id} ${keys.join(' ')}`
    const known = this.npmConfigs.get(key)
    if (known) return known
    const read = (async () => {
      const run = await runNpm({
        npm,
        args: ['config', 'get', ...keys],
        cwd: os.homedir(),
        env,
        platform: this.deps.platform,
        timeoutMs: this.timings.updateViewMs,
      })
      const failure = programFailure('npm', run, this.timings.updateViewMs)
      if (!failure) return parseNpmConfig(run.stdout)
      this.deps.diagnostics.log(
        'warn',
        `${h.def.name}: npm's configuration was not read: ${failure}`,
      )
      this.npmConfigs.delete(key)
      return null
    })()
    this.npmConfigs.set(key, read)
    return read
  }

  /** Fetches Kettu's copy of a uvx harness into uv's cache and records its version on disk. */
  private async installUvx(h: Harness): Promise<void> {
    const { launch } = h.def
    const agent = h.def.name
    const harnessId = h.def.id
    if (launch.kind !== 'uvx') throw invalidParams(t('detect.notInstalledByKettu', { agent }))
    if (h.detection?.state === 'available') return
    const choice = this.versionChoice(h)
    if (!choice) {
      throw new HostError('agent_unavailable', t('detect.noVersion', { agent }), {
        agentId: harnessId,
        state: 'not-installed',
      })
    }
    const { platform, diagnostics } = this.deps
    const env = await this.network.toolEnv(harnessId)
    const uvx = await findCommand('uvx', commandLookup(platform, env))
    if (!uvx) {
      throw new HostError(
        'agent_unavailable',
        t('detect.commandMissing', { command: 'uvx', hint: t(h.def.install.hint) }),
        { agentId: harnessId, state: 'not-installed' },
      )
    }
    if (h.def.requiresUv) {
      const asked = await this.askVersion(uvx, env)
      if ('version' in asked && compareVersions(asked.version, h.def.requiresUv) < 0) {
        throw new HostError(
          'agent_unavailable',
          t('detect.uvOutdated', {
            agent,
            required: h.def.requiresUv,
            installed: asked.version,
          }),
          { agentId: harnessId, state: 'not-installed' },
        )
      }
    }
    this.assertNoInstall(h)
    const version = choice.wanted
    const args = uvxFetchArgs(launch.package, version, launch.with)
    const command = formatCommand({ command: 'uvx', args }, platform)
    const timeoutMs = this.timings.installMs
    await this.runTask(
      h,
      'install',
      command,
      async (signal, onOutput) => {
        diagnostics.event(harnessId, 'install', command)
        const result = await (this.deps.runProgram ?? runProgram)({
          program: uvx,
          args,
          cwd: os.homedir(),
          env,
          platform,
          timeoutMs,
          signal,
          onOutput,
        })
        const problem = programFailure('uvx', result, timeoutMs)
        if (problem) throw new Error(problem)
        await writeUvxVersion(this.deps.adaptersDir, harnessId, version)
        await this.detect(h)
        if (h.detection?.state === 'available') return
        throw new Error(h.detection?.detail ?? t('agent.cannotInstall', { agent }))
      },
      (message) => t('agent.installFailed', { agent, message }),
    )
  }

  /** Installs Kettu's copy of a package harness when the user asks, which a start waits for. */
  private async installNow(h: Harness): Promise<void> {
    const home = this.home(h)
    const agentId = home.id
    if (h.installing) {
      await h.installing
      return
    }
    if (!home.starting && h.detection?.state !== 'available') await this.detect(h)
    const detection = h.detection
    if (detection?.state !== 'available') {
      throw new HostError(
        'agent_unavailable',
        detection?.detail ?? t('agent.cannotInstall', { agent: h.def.name }),
        { agentId, state: detection?.state ?? 'not-installed' },
      )
    }
    if (detection.adapter?.installed) return
    // A start that installs first.
    const starting = this.agentsOf(h).find((slot) => slot.starting)?.starting
    if (starting) {
      await starting
      return
    }
    this.assertNoInstall(h)
    const run = (async () => {
      try {
        await this.installPackage(home, { fallback: false })
        home.state = 'available'
      } catch (error) {
        if (error instanceof InstallCancelled) {
          home.state = h.detection?.state ?? 'available'
          home.detail = null
          return
        }
        const message = (error as Error).message
        // An older install still runs, so the agent stays usable and only this install failed.
        if (detection.adapter?.fallback) {
          home.state = h.detection?.state ?? 'available'
          home.detail = null
          throw new HostError('agent_error', message, { agentId })
        }
        home.state = 'failed'
        home.detail = message
        throw new HostError('agent_unavailable', home.detail, { agentId, state: 'failed' })
      } finally {
        this.emit(home)
      }
    })()
    h.installing = run
    try {
      await run
    } finally {
      h.installing = null
    }
  }

  /** Installs the harness's program by one of its vendor's routes, or the registry's archive. */
  private async installProgram(
    h: Harness,
    methodId: AgentInstallMethod['id'] | undefined,
  ): Promise<void> {
    const installs = h.def.installs
    const agent = h.def.name
    if (!installs) throw invalidParams(t('detect.notInstalledByKettu', { agent }))
    if (this.programRuns(h)) {
      throw invalidParams(t('agent.alreadyInstalled', { agent }))
    }
    const plan = methodId
      ? h.installPlans.find((candidate) => candidate.id === methodId)
      : h.installPlans.find((candidate) => candidate.available)
    if (!plan) {
      throw invalidParams(
        methodId
          ? t('agent.binaryInstall.methodMissing', { agent, method: methodId })
          : t('agent.binaryInstall.noMethod', { agent }),
      )
    }
    if (!plan.available) {
      throw invalidParams(t('agent.binaryInstall.unavailable', { command: plan.command }))
    }
    if (plan.id === 'archive') return this.installArchive(h, plan)
    if (plan.manifest) {
      const manifest = plan.manifest
      this.assertNoInstall(h)
      const { platform, diagnostics } = this.deps
      const home = os.homedir()
      const env = await this.network.toolEnv(h.def.id)
      const configuredBinary = this.deps.settings().agents[h.def.id]?.binaryPath ?? null
      if (
        configuredBinary &&
        (await (this.deps.isDesktopApp
          ? this.deps.isDesktopApp(configuredBinary)
          : isDesktopAppBinary(configuredBinary, platform)))
      ) {
        const { launch } = h.def
        const command =
          h.def.cli?.command ??
          (launch.kind === 'binary' || launch.kind === 'package' ? launch.command : null)
        throw invalidParams(
          command
            ? t('detect.programDesktopAppCommand', {
                agent,
                path: configuredBinary,
                command,
              })
            : t('detect.programDesktopApp', { agent, path: configuredBinary }),
        )
      }
      const targetPath = configuredBinary ?? manifest.spec.defaultTarget(env, platform, home)
      const timeoutMs = this.timings.installMs
      await this.runTask(
        h,
        'install',
        manifestUpdateCommand(manifest.url, targetPath),
        async (signal, onOutput) => {
          diagnostics.event(h.def.id, 'install', manifestUpdateCommand(manifest.url, targetPath))
          await (this.deps.installManifestBinary ?? installManifestBinary)({
            name: agent,
            spec: manifest.spec,
            targetPath,
            platform,
            env,
            timeoutMs,
            signal,
            fetch: this.network.fetchFor(h.def.id),
            onOutput,
          })
          this.cliVersions.clear()
          await this.detectEach(this.harnesses.values())
          if (this.programRuns(h)) return
          const folder = await installedFolder(plan, installs, {
            platform,
            home,
            npmPrefix: () => this.npmPrefix(plan.tool),
          })
          const { launch } = h.def
          const own = launch.kind === 'binary' || launch.kind === 'package' ? launch.command : null
          const command = h.def.cli?.command ?? own ?? agent
          throw new Error(
            folder
              ? t('agent.binaryInstall.notOnPath', { agent, command, folder })
              : t('agent.binaryInstall.notFound', { agent, command }),
          )
        },
        (message) => t('agent.installFailed', { agent, message }),
        plan.id,
      )
      return
    }
    const run = plan.run
    if (!run) {
      throw invalidParams(t('agent.binaryInstall.unavailable', { command: plan.command }))
    }
    this.assertNoInstall(h)
    const { platform, diagnostics } = this.deps
    const home = os.homedir()
    const timeoutMs = this.timings.installMs
    await this.runTask(
      h,
      'install',
      plan.command,
      async (signal, onOutput) => {
        diagnostics.event(h.def.id, 'install', plan.command)
        const result = await (this.deps.runProgram ?? runProgram)({
          program: run.program,
          args: run.args,
          cwd: home,
          env: await this.network.toolEnv(h.def.id),
          platform,
          timeoutMs,
          signal,
          onOutput,
        })
        const name = path.basename(run.program).replace(/\.(?:cmd|exe)$/i, '')
        const failure = programFailure(name, result, timeoutMs)
        if (failure) throw new Error(failure)
        // The script adds its folder to PATH in shell startup files, which a new login shell reads.
        await this.deps.env.reload()
        this.cliVersions.clear()
        await this.detectEach(this.harnesses.values())
        if (this.programRuns(h)) return
        const folder = await installedFolder(plan, installs, {
          platform,
          home,
          npmPrefix: () => this.npmPrefix(plan.tool),
        })
        const { launch } = h.def
        const own = launch.kind === 'binary' || launch.kind === 'package' ? launch.command : null
        const command = h.def.cli?.command ?? own ?? agent
        throw new Error(
          folder
            ? t('agent.binaryInstall.notOnPath', { agent, command, folder })
            : t('agent.binaryInstall.notFound', { agent, command }),
        )
      },
      (message) => t('agent.installFailed', { agent, message }),
      plan.id,
    )
  }

  /**
   * Whether detection found the harness's program to run: for a package harness, the user's own,
   * since one without it is available only to install Kettu's.
   */
  private programRuns(h: Harness): boolean {
    const detection = h.detection
    return detection?.state === 'available' && (h.def.launch.kind !== 'package' || !!detection.cli)
  }

  /** Downloads the registry's archive for the harness, then detects again so it turns available. */
  private async installArchive(h: Harness, plan: InstallPlan): Promise<void> {
    const archive = plan.archive
    if (!archive) throw invalidParams(t('agent.binaryInstall.noArchive', { agent: h.def.name }))
    this.assertNoInstall(h)
    const { platform, diagnostics } = this.deps
    const agent = h.def.name
    const timeoutMs = this.timings.installMs
    await this.runTask(
      h,
      'install',
      plan.command,
      async (signal, onOutput) => {
        diagnostics.event(h.def.id, 'install', plan.command)
        const installed = await (this.deps.installArchive ?? installArchive)({
          root: this.deps.adaptersDir,
          agentId: h.def.id,
          version: archive.version,
          url: archive.url,
          ...(archive.sha256 ? { sha256: archive.sha256 } : {}),
          cmd: archive.cmd,
          ...(archive.args ? { args: archive.args } : {}),
          ...(archive.bare ? { bare: true as const } : {}),
          platform,
          env: await this.network.toolEnv(h.def.id),
          fetch: this.network.fetchFor(h.def.id),
          timeoutMs,
          signal,
          onOutput,
        })
        // A vendor file with no hash from the registry is installed, and the measured hash logged.
        if (!archive.sha256) {
          diagnostics.log(
            'warn',
            `${archive.url} has no SHA-256 in the registry; installed the file with ${installed.sha256}.`,
          )
        }
        await this.detect(h)
        if (h.detection?.state === 'available') return
        throw new Error(t('agent.binaryInstall.incomplete', { agent }))
      },
      (message) => t('agent.installFailed', { agent, message }),
      plan.id,
    )
  }

  /** `npm prefix -g`, the folder global installs go to; null when npm does not say. */
  private async npmPrefix(npm: string | null): Promise<string | null> {
    if (!npm) return null
    const run = await (this.deps.runProgram ?? runProgram)({
      program: npm,
      args: ['prefix', '-g'],
      cwd: os.homedir(),
      env: this.deps.env.agentEnv(),
      platform: this.deps.platform,
      timeoutMs: this.timings.updateViewMs,
    })
    const prefix = run.code === 0 ? run.stdout.trim() : ''
    return prefix === '' ? null : prefix
  }

  /** Runs an install or update as the harness's task, with its progress, failure and cancel. */
  private async runTask(
    h: Harness,
    kind: AgentTask['kind'],
    command: string,
    work: (signal: AbortSignal, onOutput: (text: string) => void) => Promise<void>,
    failure: (message: string) => string,
    method: AgentTask['method'] = null,
  ): Promise<void> {
    // Nothing installs once the quit has begun, as though cancelled at once.
    if (this.stopped) return
    const abort = new AbortController()
    h.taskOutput.clear()
    h.task = { kind, state: 'running', command, method, error: null }
    h.taskAbort = abort
    this.emit(this.home(h))
    const run = (async () => {
      try {
        await work(abort.signal, (text) => this.onTaskOutput(h, text))
        h.task = null
      } catch (error) {
        if (abort.signal.aborted) {
          h.task = null
          return
        }
        const message = failure((error as Error).message)
        this.deps.diagnostics.event(h.def.id, `${kind} failed`, message)
        const network = isDownloadError(error) ? { network: true } : {}
        h.task = { kind, state: 'failed', command, method, error: message, ...network }
        const busy = kind === 'update' && error instanceof HostError && error.code === 'busy'
        throw new HostError(busy ? 'busy' : 'agent_error', message, { agentId: h.def.id })
      } finally {
        h.taskAbort = null
        this.emit(this.home(h))
      }
    })()
    h.taskRun = run
    try {
      await run
    } finally {
      if (h.taskRun === run) h.taskRun = null
    }
  }

  /**
   * Stops a running install or update, its process tree and its partial directory included, or
   * clears one that failed. Resolves once it has stopped.
   */
  async cancelTask(agentId: AgentId): Promise<void> {
    const { h } = this.slot(agentId)
    if (h.task?.state === 'failed') {
      h.task = null
      this.emit(this.home(h))
      return
    }
    if (h.task?.state === 'running') {
      h.taskAbort?.abort()
      await h.taskRun?.catch(() => {})
      return
    }
    // A package harness's first-use install, whether a start or Install asked for it.
    if (h.installAbort) {
      h.installAbort.abort()
      await Promise.all([
        h.installing?.catch(() => {}),
        ...this.agentsOf(h).map((slot) => slot.starting?.catch(() => {})),
      ])
    }
  }

  /**
   * A failed task whose aim was reached some other way: the harness was installed meanwhile, such
   * as by a program picked in Settings, or the update it was for is no longer offered.
   */
  private taskSettled(h: Harness): boolean {
    if (h.task?.kind === 'update') {
      return (
        h.detection?.state === 'available' && this.updateOf(h) === null && !this.cliUpdateVersion(h)
      )
    }
    const adapter = h.detection?.state === 'available' ? h.detection.adapter : null
    return h.detection?.state === 'available' && (!adapter || !!adapter.current)
  }

  private onTaskOutput(h: Harness, text: string): void {
    this.deps.diagnostics.stderr(h.def.id, text)
    h.taskOutput.push(text)
    const home = this.home(h)
    home.progressTimer ??= setTimeout(() => {
      home.progressTimer = null
      this.emit(home)
    }, this.timings.progressMs)
  }

  /** Clears `failed` and starts the agent again when live sessions need it. */
  async retry(agentId: AgentId): Promise<void> {
    const slot = this.registeredSlot(agentId)
    if (slot.state === 'failed') {
      slot.failures = []
      slot.state = 'available'
      slot.detail = null
      slot.preferredFailed = null
      await this.detect(slot.h)
    }
    if (this.hooks.liveSessions(agentId) > 0 && !slot.runtime) await this.ensureReady(agentId)
  }

  /** Arms or clears the idle stop after the agent's live session count changed. */
  sessionsChanged(agentId: AgentId): void {
    const slot = this.slots.get(agentId)
    if (!slot) return
    this.usageLimits.scheduleDeferredLimitsFlush(slot)
    if (this.hooks.liveSessions(agentId) > 0) slot.quotaOnly = false
    const live = liveSessionCount(slot, this.hooks)
    if (live === 0 && slot.openCodeRestartPending && !this.stopped) {
      this.configWatch.scheduleOpenCodePendingFlush(slot)
      return
    }
    const busy = busySessionCount(slot, this.hooks)
    if (slot.def.id === 'claude-code' && busy === 0 && runsOnOldAccount(slot)) {
      processMoved(slot, this.hooks)
    }
    if (busy === 0 && slot.proxyRestartPending && !this.stopped) {
      this.configWatch.scheduleProxyPendingFlush(slot)
      return
    }
    if (busy === 0 && slot.codexRestartPending && !this.stopped) {
      this.configWatch.scheduleCodexPendingFlush(slot)
      return
    }
    if (
      !this.stopped &&
      ((busy === 0 && slot.claudeRefreshPending) || (live === 0 && slot.claudeRestartPending))
    ) {
      this.configWatch.scheduleClaudePendingFlush(slot)
      return
    }
    if (live === 0 && slot.unhealthyRestartPending && !this.stopped) {
      this.scheduleUnhealthyPendingFlush(slot)
      return
    }
    if (slot.def.id === 'antigravity' && !this.stopped) {
      this.flushPendingAntigravityOptions(slot)
    }
    if (live > 0 || !slot.runtime || slot.def.external?.keepRunning()) {
      if (slot.idleTimer) {
        clearTimeout(slot.idleTimer)
        slot.idleTimer = null
      }
      return
    }
    slot.idleTimer ??= setTimeout(() => {
      slot.idleTimer = null
      if (liveSessionCount(slot, this.hooks) === 0 && !slot.signInAbort) {
        this.deps.diagnostics.event(agentId, 'idle stop')
        void this.stop(agentId)
      }
    }, this.timings.idleMs)
  }

  /**
   * Notifies the manager that a session of `agentId` changed its busy state (turn, approval, or
   * background work). Flushes any deferred Antigravity limits read once that account home is idle.
   */
  sessionActivityChanged(agentId: AgentId): void {
    const slot = this.slots.get(agentId)
    if (!slot) return
    const busy = busySessionCount(slot, this.hooks)
    const agyBusy =
      slot.def.id === 'antigravity'
        ? (this.hooks.activeTurnSessions ?? this.hooks.busySessions ?? this.hooks.liveSessions)(
            agentId,
          )
        : busy
    const wasBusy = slot.agyWasBusy
    slot.agyWasBusy = agyBusy > 0
    const becameIdle = wasBusy && agyBusy === 0
    // When sessions become idle or pause into background wait, flush deferred reads and follow up
    // on expired or cooldown-eligible Antigravity limits.
    this.usageLimits.scheduleDeferredLimitsFlush(slot, true, becameIdle)
    if (slot.def.id === 'antigravity' && agyBusy === 0 && !this.stopped) {
      this.flushPendingAntigravityOptions(slot)
    }
    if (busy === 0 && slot.proxyRestartPending && !this.stopped) {
      this.configWatch.scheduleProxyPendingFlush(slot)
    }
    if (busy === 0 && slot.codexRestartPending && !this.stopped) {
      this.configWatch.scheduleCodexPendingFlush(slot)
    }
    if (
      !this.stopped &&
      ((busy === 0 && slot.claudeRefreshPending) ||
        (liveSessionCount(slot, this.hooks) === 0 && slot.claudeRestartPending))
    ) {
      this.configWatch.scheduleClaudePendingFlush(slot)
    }
    if (!this.stopped && liveSessionCount(slot, this.hooks) === 0 && slot.unhealthyRestartPending) {
      this.scheduleUnhealthyPendingFlush(slot)
    }
  }

  /**
   * Immediately recycles an unhealthy agent runtime when no sessions remain attached, or queues
   * an immediate recycle once the runtime becomes idle (instead of keeping it alive for `idleMs`).
   */
  async recycleUnhealthy(agentId: AgentId, reason = 'unhealthy subprocess'): Promise<void> {
    const slot = this.slots.get(agentId)
    if (!slot || !slot.runtime || this.stopped) return
    const live = liveSessionCount(slot, this.hooks)
    const busy = busySessionCount(slot, this.hooks)
    if (live === 0 && busy === 0) {
      slot.unhealthyRestartPending = false
      this.deps.diagnostics.event(agentId, 'unhealthy recycle', reason)
      await this.stopProcess(slot)
      return
    }
    if (!slot.runtime.init.capabilities.closeSession || hiddenSessionCount(slot) > 0) {
      slot.unhealthyRestartPending = true
    }
  }

  private scheduleUnhealthyPendingFlush(slot: Slot): void {
    if (slot.unhealthyIdleFlush || this.stopped) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.unhealthyIdleFlush = Promise.resolve().then(async () => {
      try {
        if (this.stopped || !slot.unhealthyRestartPending) return
        if (liveSessionCount(slot, this.hooks) > 0) return
        if (busySessionCount(slot, this.hooks) > 0) return
        if (slot.runtime) {
          this.deps.diagnostics.event(slot.id, 'unhealthy recycle', 'idle after poisoned state')
          await this.stopProcess(slot)
        }
        slot.unhealthyRestartPending = false
      } catch (err) {
        this.deps.diagnostics.log('warn', `${slot.name}: pending flush failed: ${String(err)}`)
      } finally {
        slot.unhealthyIdleFlush = null
      }
    })
  }

  /**
   * Probes whether a running shared agent connection still responds to lightweight control-plane
   * checks; immediately terminates and detaches the process if the probe times out.
   */
  async probeUnresponsive(agentId: AgentId, reason: string): Promise<boolean> {
    const slot = this.slots.get(agentId)
    if (!slot || this.stopped || slot.intentionalStop || slot.stopping) return false
    const runtime = slot.runtime
    const launched = slot.launched
    if (!runtime || !launched || runtime.connection.isClosed) return false
    if (!runtime.connection.probeLiveness) return false
    if (slot.livenessCheck) return slot.livenessCheck
    const check = (async (): Promise<boolean> => {
      const alive = await runtime.connection.probeLiveness!().catch(() => true)
      if (alive || this.stopped || slot.launched !== launched || runtime.connection.isClosed) {
        return false
      }
      await this.terminateUnresponsive(slot, launched, reason)
      return true
    })().finally(() => {
      if (slot.livenessCheck === check) slot.livenessCheck = null
    })
    slot.livenessCheck = check
    return check
  }

  /**
   * Force-terminates a wedged or runtime-panicked agent process immediately without waiting for
   * active sessions to go idle. Closes the connection first to unblock pending RPCs and leaves
   * `intentionalStop` false so `onExit`/`letGo` notifies sessions via `agentExited`. During a start
   * it fails that start, which ends the process itself. Null when nothing was done.
   */
  private terminateUnresponsive(
    slot: Slot,
    launched: AgentRun,
    reason: string,
  ): Promise<void> | null {
    if (
      this.stopped ||
      slot.intentionalStop ||
      slot.stopping ||
      slot.launched !== launched ||
      slot.terminatingLaunched === launched
    ) {
      return null
    }
    if (slot.starting) {
      if (!slot.failStart) return null
      this.deps.diagnostics.event(slot.id, 'unhealthy start', reason)
      slot.failStart(reason)
      return Promise.resolve()
    }
    slot.terminatingLaunched = launched
    slot.unresponsiveReason = reason
    for (const timer of [slot.idleTimer, slot.progressTimer]) {
      if (timer) clearTimeout(timer)
    }
    slot.idleTimer = slot.progressTimer = null
    slot.proxyRestartPending = false
    slot.unhealthyRestartPending = false
    this.deps.diagnostics.event(slot.id, 'unhealthy terminate', reason)
    this.deps.diagnostics.log(
      'warn',
      `${slot.name} became unresponsive (${reason}); terminating process`,
    )
    const connection = slot.runtime?.connection ?? null
    slot.state = 'stopping'
    this.emit(slot)
    const stopRun = this.noteTree(launched)
      .then(() => launched.stop(this.tools()))
      .then((info) => {
        if (!launched.hasExited) this.letGo(slot, launched, info)
        return this.reapTree(slot, launched)
      })
    slot.stopping = stopRun
    connection?.close()
    return stopRun.finally(() => {
      if (slot.stopping === stopRun) slot.stopping = null
      if (slot.terminatingLaunched === launched) slot.terminatingLaunched = null
    })
  }

  async stop(agentId: AgentId): Promise<void> {
    const slot = this.slot(agentId)
    // An install runs for the whole harness, so only a quit stops it.
    if (this.stopped) {
      slot.h.installAbort?.abort(QUIT_REASON)
      if (slot.h.installing) await slot.h.installing.catch(() => {})
    }
    await this.stopProcess(slot)
  }

  /**
   * Stops the agent's process, after a start in progress settles. A quit does not wait for a
   * start that has launched its process, up to 30 s of `initialize`: it stops that process now.
   */
  private async stopProcess(slot: Slot): Promise<void> {
    for (const timer of [slot.idleTimer, slot.progressTimer]) {
      if (timer) clearTimeout(timer)
    }
    slot.idleTimer = slot.progressTimer = null
    slot.proxyRestartPending = false
    slot.unhealthyRestartPending = false
    slot.launchAbort?.abort()
    if (slot.stopping) await slot.stopping
    if (slot.starting && !(this.stopped && slot.launched)) await slot.starting.catch(() => {})
    // The hidden session that read the options goes before the agent does. Only its removal is
    // waited for, not a `session/new` still unanswered, whose late answer is removed anyway.
    if (slot.optionsRemoval) await settledWithin(slot.optionsRemoval, REMOVAL_WAIT_MS)
    const launched = slot.launched
    if (!launched) return
    slot.intentionalStop = true
    slot.state = 'stopping'
    this.emit(slot)
    slot.stopping = this.noteTree(launched)
      .then(() => launched.stop(this.tools()))
      .then((info) => {
        if (!launched.hasExited) this.letGo(slot, launched, info)
        return this.reapTree(slot, launched)
      })
    try {
      await slot.stopping
    } finally {
      slot.stopping = null
    }
  }

  /** Whether a process of the agent that its stop gave up still runs. */
  private givenUpRuns(slot: Slot): boolean {
    return [...this.givenUp].some(([launched, owner]) => owner === slot && !launched.hasExited)
  }

  /**
   * Gives up a process its stop did not end, such as one whose `taskkill` failed: its stdin is
   * closed, so its runtime is never handed out again, and the next start runs a new process. It
   * stays listed for main until it exits, and its tree is stopped once more now and at quit.
   */
  private clearReleasedRuntime(slot: Slot): string | null {
    slot.launched = null
    slot.runtime = null
    this.deps.diagnostics.releaseAgent(slot.id)
    slot.startedAt = 0
    slot.terminatingLaunched = null
    slot.livenessCheck = null
    const unresponsiveReason = slot.unresponsiveReason
    slot.unresponsiveReason = null
    this.configWatch.clearOpenCodeRuntimeState(slot)
    this.configWatch.clearCodexRuntimeState(slot)
    this.configWatch.clearClaudeRuntimeState(slot)
    slot.proxyRestartPending = false
    slot.unhealthyRestartPending = false
    return unresponsiveReason
  }

  private letGo(slot: Slot, launched: AgentRun, info: ExitInfo): void {
    if (slot.launched !== launched) return
    const { diagnostics } = this.deps
    diagnostics.event(slot.id, 'stop failed', describeExit(info))
    diagnostics.log('warn', `${slot.name} did not stop: ${describeExit(info)}`)
    slot.runtime?.connection.close()
    const unresponsiveReason = this.clearReleasedRuntime(slot)
    slot.optionsRefreshPending = false
    slot.agyOptionsRefreshPending = false
    this.givenUp.set(launched, slot)
    this.emitProcesses()
    void this.reapTree(slot, launched)
    // A start that failed reports itself.
    if (slot.starting) return
    if (!slot.intentionalStop) {
      const exitInfo: ExitInfo =
        unresponsiveReason && !info.error ? { ...info, error: unresponsiveReason } : info
      slot.lastExit = { at: Date.now(), info: exitInfo }
      this.hooks.agentExited(slot.id, exitInfo)
      if (this.recordFailure(slot)) {
        slot.state = 'failed'
        slot.detail = t('agent.stoppedTooOften', {
          detail: t('agent.exited', { exit: exitText(slot.name, exitInfo) }),
          count: this.timings.maxFailures,
        })
        this.emit(slot)
        return
      }
    }
    slot.state = slot.h.detection?.state ?? 'available'
    slot.detail = null
    this.emit(slot)
  }

  /** Only a quit is short of time, and only it gets the process tools' short limits. */
  private tools(): ToolOptions {
    return { quitting: this.stopped }
  }

  private noteTree(launched: AgentRun): Promise<void> {
    const { trees } = this.deps
    if (!trees || launched.pid === null || launched.hasExited) return Promise.resolve()
    return trees.note({ pid: launched.pid, startedAt: launched.startedAt }, this.tools())
  }

  /** What the agent's process left behind once it exited: CLIs, servers, commands it ran. */
  private reapTree(slot: Slot, launched: AgentRun): Promise<void> {
    const { trees } = this.deps
    if (!trees || launched.pid === null) return Promise.resolve()
    const root = { pid: launched.pid, startedAt: launched.startedAt }
    if (slot.def.plugin) this.pluginTrees?.forget(slot.id, String(root.pid))
    return trees.reap(root, slot.name, this.tools())
  }

  /**
   * Stops every agent in parallel, with the documented sequence, and every task and check, for a
   * quit. After `quitStopMs` it kills what still runs instead, so that the host still writes the
   * process record before main kills it; what that misses stays in the process record for the next host.
   */
  async stopAll(): Promise<void> {
    this.stopped = true
    this.accountAbort.abort(QUIT_REASON)
    this.agyLogin.dispose()
    this.updateChecksScheduled = false
    if (this.updateTimer) clearTimeout(this.updateTimer)
    this.updateTimer = null
    if (this.registryTimer) clearTimeout(this.registryTimer)
    this.registryTimer = null
    if (this.limitsTimer) clearInterval(this.limitsTimer)
    this.limitsTimer = null
    this.configWatch.stopListWatch()
    this.configWatch.openCodeWatchEnabled = false
    for (const unwatch of this.configWatch.openCodeWatchers.values()) unwatch()
    this.configWatch.openCodeWatchers.clear()
    this.deferredLimitsHomes.clear()
    for (const slot of this.slots.values()) {
      slot.launchAbort?.abort(QUIT_REASON)
      this.usageLimits.clearAntigravityLimitsDeferred(slot)
      slot.openCodeRestartPending = false
      slot.openCodeOptionsDirty = false
      slot.openCodeProbedFingerprint = null
      slot.codexRestartPending = false
      slot.codexOptionsDirty = false
      slot.codexProbedFingerprint = null
      slot.claudeRefreshPending = false
      slot.claudeRestartPending = false
      slot.claudeOptionsDirty = false
      slot.claudeProbedFingerprint = null
      if (slot.resetsRetry) clearTimeout(slot.resetsRetry)
      slot.resetsRetry = null
    }
    this.updateAbort?.abort(QUIT_REASON)
    const slots = [...this.slots.values()]
    const harnesses = [...this.harnesses.values()]
    for (const h of harnesses) h.taskAbort?.abort(QUIT_REASON)
    const stops = Promise.all([
      this.updateCheck,
      ...harnesses.map((h) => this.stopAutoUpdate(h, QUIT_REASON)),
      ...harnesses.map((h) => h.taskRun?.catch(() => {})),
      ...slots.map((slot) =>
        this.stop(slot.id).then(() => this.pluginTrees?.stopped(slot.id, { quitting: true })),
      ),
      ...slots.map((slot) => this.usageLimits.cancelAntigravityUsage(slot, QUIT_REASON)),
      ...[...this.accountServers].map(([child, slot]) => this.stopChild(slot, child, this.tools())),
      ...[...this.givenUp].map(([launched, slot]) => this.reapTree(slot, launched)),
    ]).then(() => true)
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), this.timings.quitStopMs)
    })
    const stopped = await Promise.race([stops, late])
    clearTimeout(timer)
    if (stopped) return
    const running = new Map<AgentRun, Slot>([...this.givenUp, ...this.accountServers])
    for (const slot of slots) if (slot.launched) running.set(slot.launched, slot)
    await Promise.all(
      [...running].map(([launched, slot]) => {
        if (launched.hasExited) return
        this.deps.diagnostics.log(
          'warn',
          `${slot.name} had not stopped ${this.timings.quitStopMs / 1000} s into the quit; killing it`,
        )
        return launched.kill()
      }),
    )
  }

  // Sign-in, account and limits.

  private connectionHooks(slot: Slot, generation: number): ConnectionHooks {
    const { diagnostics, acpMessages } = this.deps
    const agentId = slot.id
    const protocol = protocolFor(slot.def, this.deps, slot.protocol)
    const acp = protocol === 'acp' || protocol === 'acp-folders' || protocol === 'acp-providers'
    return {
      traffic: (direction, message) => {
        if (direction === 'in' && slot.runGeneration === generation) slot.heard++
        diagnostics.traffic(agentId, direction, message)
        if (acp) acpMessages?.add(agentId, direction, message)
        for (const run of this.processesOf(slot)) {
          if (run.pid != null) this.deps.trees?.active({ pid: run.pid, startedAt: run.startedAt })
        }
      },
      account: (account) => {
        if (slot.runGeneration !== generation) return
        if (slot.def.id === 'codex' && (slot.codexRestartPending || runsOnOldAccount(slot))) return
        if (this.usageLimits.droid.isRuntimeKeyStale(slot)) return
        this.setAccount(slot, account)
      },
      gatewayModels: async () => (await this.deps.gateways?.offered(agentId)) ?? null,
      balances: (balances) => {
        if (
          slot.runGeneration !== generation ||
          throughGateway(slot) ||
          codexWithoutChatGptAuth(slot) ||
          runsOnOldAccount(slot) ||
          (slot.def.id === 'codex' && slot.codexRestartPending) ||
          this.isOfficialDisabled(agentId)
        ) {
          return
        }
        if (JSON.stringify(slot.balances) === JSON.stringify(balances)) return
        slot.balances = balances
        this.emit(slot)
      },
      codexCredits: (state, observedAt) => {
        if (
          slot.def.id !== 'codex' ||
          slot.runGeneration !== generation ||
          throughGateway(slot) ||
          codexWithoutChatGptAuth(slot) ||
          runsOnOldAccount(slot) ||
          slot.codexRestartPending ||
          this.isOfficialDisabled(agentId)
        ) {
          return
        }
        slot.codexCreditsState = state
        slot.codexCreditsObservedAt = observedAt
        if (state === 'unavailable') {
          this.revokeCodexExtraUsage(slot, observedAt)
        }
      },
      modelProviders: (providers) => {
        if (JSON.stringify(providers) === JSON.stringify(slot.modelProviders)) return
        slot.modelProviders = providers
        this.emit(slot)
      },
      signInShown: (method) => {
        slot.answeredSignIn = method
        slot.signInAnswered = true
        const decided = this.usageLimits.decideSignIn(slot)
        if (antigravityLimitsRead(decided) === 'read') {
          if (slot.limitsUnsupported && slot.agyLimitsReason === null) {
            slot.limitsUnsupported = false
            slot.limitsReadAt = 0
          }
        } else if (this.usageLimits.antigravityHasNoPlan(slot, decided)) {
          this.usageLimits.clearAntigravityLimitsDeferred(slot)
        }
        // No ACP session reports Google Antigravity's limits, so read them once a Google plan
        // sign-in is observed.
        if (
          !this.usageLimits.hasLimits(slot.id) ||
          antigravityLimitsRead(decided) !== 'read' ||
          slot.agyLimitsReason !== null ||
          slot.limits.size > 0 ||
          slot.balances.length > 0
        ) {
          return
        }
        this.usageLimits.refreshLimits(slot.id).catch((error: unknown) => {
          const message = (error as Error).message
          this.deps.diagnostics.log('warn', `${slot.name}: the plan limits read failed: ${message}`)
        })
      },
      authState: (state) => this.usageLimits.droid.handleAuthState(slot, generation, state),
      ignored: (sessionId, what) => diagnostics.ignored(agentId, sessionId, what),
      unresponsive: (reason) => {
        if (slot.runGeneration !== generation || this.stopped || slot.intentionalStop) return false
        const launched = slot.launched
        if (!launched || !slot.runtime) return false
        return this.terminateUnresponsive(slot, launched, reason) !== null
      },
      networkTrouble: () => {
        void this.deps.env.refreshSystemProxy({ force: true }).catch(() => {})
      },
      log: (level, message, data) => diagnostics.log(level, `${slot.name}: ${message}`, data),
      threadHeld: (threadId, codexHome) => {
        const { trees } = this.deps
        if (!trees) return
        void threadHolder(codexHome, threadId, { trees, asker: slot.launched?.pid ?? null }).then(
          (holder) => diagnostics.log('warn', holderText(threadId, holder)),
        )
      },
      accountRefused: () => {
        if (slot.accountRefused) return
        slot.accountRefused = true
        this.emit(slot)
      },
      ...this.usageLimits.droid.hooks(slot),
      ...(slot.def.id === 'antigravity'
        ? {
            fetch: this.network.fetchFor(agentId),
            isBusy: () => this.usageLimits.antigravityBusy(slot),
            limitsObserved: (limits: PlanLimit[], now: number) => {
              if (limits.length === 0 || runsOnOldAccount(slot)) return
              if (throughGateway(slot) || this.isOfficialDisabled(agentId)) return
              this.usageLimits.applyVendorUsage(
                slot,
                { limits: mergeObserved(limits, slot.limits, now), balances: slot.balances },
                now,
              )
              this.usageLimits.resetLimitsBackoff(slot)
              this.usageLimits.limitsReadEnded(slot, null)
            },
            limitsAdminManaged: (now: number) => {
              if (throughGateway(slot) || runsOnOldAccount(slot)) return
              if (this.isOfficialDisabled(agentId)) return
              slot.limitsFailures = 0
              slot.limitsNextReadAt = 0
              slot.limitsFailedAt = 0
              slot.agyLimitsReason = 'administrator-managed'
              slot.limitsUnsupported = true
              this.usageLimits.applyVendorUsage(slot, { limits: [], balances: [] }, now, {
                skipOptionsRefresh: true,
                dropLimits: true,
              })
            },
          }
        : {}),
    }
  }

  private setAccount(
    slot: Slot,
    account: AgentAccount,
    options?: { skipClaudeProfile?: boolean; skipAutoLimitsRefresh?: boolean },
  ): void {
    if (account.kind === 'none') {
      this.guardAuthFlip(slot, () => this.applyAccount(slot, account, options))
      return
    }
    slot.proxyAuthGuardSeq++
    slot.proxySuppressedAuth = false
    this.applyAccount(slot, account, options)
  }

  private applyAccount(
    slot: Slot,
    account: AgentAccount,
    options?: { skipClaudeProfile?: boolean; skipAutoLimitsRefresh?: boolean },
  ): void {
    const beforeSnapshot = accountSnapshot(slot)
    const wasRequired = slot.signIn === 'required'
    const before = slot.account
    const agyWithoutAuthStatus =
      slot.def.id === 'antigravity' && !account.email && !slot.runtime?.init.capabilities.authStatus
    // When `readPlan()` reports a different Google plan tier than the cached one, drop the old
    // email and limits rather than attaching the previous account's email to the new plan.
    const agyPlanChanged =
      agyWithoutAuthStatus &&
      before?.kind === 'account' &&
      account.kind === 'account' &&
      Boolean(before.label) &&
      Boolean(account.label) &&
      before.label !== account.label
    if (agyPlanChanged) {
      slot.agyStateEpoch++
      slot.agyEmail = null
      slot.agyLimitsReason = null
      slot.limitsUnsupported = false
      slot.limits.clear()
      slot.limitsReadAt = 0
      this.usageLimits.clearAntigravityLimitsDeferred(slot)
    }
    const knownAgyEmail =
      slot.agyEmail ??
      (!agyPlanChanged && before?.kind === 'account' && account.kind === 'account'
        ? before.email
        : null)
    let enriched =
      agyWithoutAuthStatus && knownAgyEmail ? { ...account, email: knownAgyEmail } : account
    const idDiffers = Boolean(before?.id && enriched.id && before.id !== enriched.id)
    // An unmarked legacy nickname with the billing prefix is indistinguishable from a plan.
    if (
      slot.def.id === 'codebuddy' &&
      enriched.id &&
      before?.id === enriched.id &&
      before.kind === 'account' &&
      enriched.kind === 'account' &&
      (before.email === null || enriched.email === null || before.email === enriched.email)
    ) {
      const keepPlan =
        enriched.nicknameLabel && !before.nicknameLabel && hasCodebuddyPlanPrefix(before.label)
      enriched = { ...(keepPlan ? before : enriched), email: enriched.email ?? before.email }
    }
    // Grok's sign-in names no plan: the one its billing gave the same account stays.
    const named =
      enriched.label ||
      idDiffers ||
      before?.kind !== enriched.kind ||
      before.email !== enriched.email
        ? enriched
        : { ...enriched, label: before.label }
    const same =
      !idDiffers &&
      before?.kind === named.kind &&
      before.label === named.label &&
      before.email === named.email
    slot.account =
      !agyPlanChanged && !options?.skipClaudeProfile && same && before.tier && !named.tier
        ? { ...named, tier: before.tier }
        : named
    if (slot.def.id === 'claude-code') {
      slot.claudeTokenIdentityAuthoritative =
        slot.account.kind === 'account' && slot.account.email !== null
      if (slot.account.kind !== 'account') {
        slot.claudeAuthStatusOAuthToken = false
      }
    }
    if (slot.def.id === 'antigravity' && slot.account.kind === 'account' && slot.account.label) {
      slot.agyPlanNeedsRefresh = false
    }
    // A gateway has no plan: windows kept from a sign-in before it would show as its limits.
    if (throughGateway(slot) || claudeWithoutSubscription(slot) || codexWithoutChatGptAuth(slot)) {
      slot.limits.clear()
      slot.balances = []
      this.usageLimits.clearLimitsError(slot)
      if (slot.def.id === 'codex') {
        slot.resets = null
        slot.resetsError = null
        this.resetCodexCreditsTracking(slot)
      }
    }
    if (named.kind === 'none') {
      slot.balances = []
      slot.signIn = 'required'
    } else if (!slot.credentialExpired) {
      slot.signIn = 'signed-in'
    }
    if (slot.def.id === 'cursor' && before?.email && before.email !== slot.account.email) {
      this.resetCursorExtraUsage(slot)
      const own = endExtraUsage([...slot.limits.values()], Date.now())
      slot.limits = new Map(own.map((limit) => [limit.window, limit]))
    }
    const identityChanged = accountIdentityChanged(beforeSnapshot, accountSnapshot(slot))
    const modelsMayHaveChanged = accountModelsMayHaveChanged(slot, before, slot.account)
    const codexWorkspaceChanged =
      slot.def.id === 'codex' &&
      before !== null &&
      (identityChanged ||
        (before.kind === 'account' &&
          slot.account.kind === 'account' &&
          before.label !== 'ChatGPT' &&
          slot.account.label !== 'ChatGPT' &&
          before.label !== slot.account.label))
    if (before?.kind !== slot.account?.kind || identityChanged) {
      this.usageLimits.resetLimitsBackoff(slot)
    }
    // Limits are the account's: another one starts without them, whichever agent it is.
    const moved = settleLimitsOwner(slot)
    if (!moved && isAccountIdentitySwitch(before, slot.account)) {
      accountMoved(slot)
      processMoved(slot, this.hooks)
    } else if (moved) {
      processMoved(slot, this.hooks)
    }
    if (codexWorkspaceChanged || (slot.def.id === 'codex' && moved)) {
      slot.limits.clear()
      slot.limitsReadAt = 0
      slot.balances = []
      slot.resets = null
      slot.resetsError = null
      slot.resetsReadAt = 0
      this.resetCodexCreditsTracking(slot)
    }
    this.emit(slot)
    const autoRefreshLimits =
      moved &&
      !options?.skipAutoLimitsRefresh &&
      !(slot.def.id === 'codex' && (slot.codexRestartPending || runsOnOldAccount(slot)))
    if (identityChanged) {
      const changed = Promise.resolve(this.hooks.accountChanged(slot.id))
      if (autoRefreshLimits) {
        void changed.then(() => {
          if (!this.stopped && this.has(slot.id) && !this.isDisabled(slot.id)) {
            return this.usageLimits.refreshLimits(slot.id).catch(() => {})
          }
          return undefined
        })
      } else {
        void changed
      }
    } else if (autoRefreshLimits) {
      this.usageLimits.refreshLimits(slot.id).catch(() => {})
    }
    if (wasRequired && slot.signIn === 'signed-in') this.hooks.signedIn(slot.id)
    if (modelsMayHaveChanged && !(slot.def.id === 'antigravity' && slot.agyProbingOptions)) {
      this.scheduleOptionsRefresh(slot)
    }
    if (
      slot.def.id === 'claude-code' &&
      account.kind === 'account' &&
      !options?.skipClaudeProfile
    ) {
      void this.readTier(slot, slot.account)
    }
    if (agyWithoutAuthStatus && account.kind === 'account') {
      void this.usageLimits.readSignInMethod(slot)
    }
  }

  private claudeHome(env: Env): string {
    const { platform } = this.deps
    const homeVar = platform === 'win32' ? 'USERPROFILE' : 'HOME'
    return getEnv(env, homeVar, platform)?.trim() || this.deps.homeDir || os.homedir()
  }

  /** Adds the subscription's tier, which only Claude Code's own `.claude.json` holds. */
  private async readTier(slot: Slot, account: AgentAccount): Promise<void> {
    const { platform } = this.deps
    const env = this.startEnv(slot)
    const settings = await this.readClaudeUserSettings(slot, env)
    if (slot.account !== account) return
    // CLAUDE_CODE_OAUTH_TOKEN authenticates independently of `.claude.json`'s cached oauthAccount;
    // never fall back to that file's email, plan, or tier for token-authenticated agents.
    if (hasClaudeOAuthToken(env, settings, platform) || slot.claudeAuthStatusOAuthToken) {
      if (account.tier) {
        slot.account = { kind: account.kind, label: account.label, email: account.email }
        this.emit(slot)
      }
      return
    }
    const home = this.claudeHome(env)
    const folder = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      home,
      platform,
      this.chosenFolder(slot),
    ).find((location) => location.id === 'folder')
    if (!folder) return
    const file = claudeJsonPath(folder, home, platform)
    const profile = await readClaudeProfile(file, (level, message) =>
      this.deps.diagnostics.log(level, message),
    )
    // The account may have changed, or the agent been stopped and its account forgotten, meanwhile.
    if (!profile || slot.account !== account) return
    // Do not apply cached `.claude.json` plan/tier metadata when its email belongs to another account.
    if (
      account.email !== null &&
      profile.email !== null &&
      account.email.trim().toLowerCase() !== profile.email.trim().toLowerCase()
    ) {
      return
    }
    const email = account.email ?? profile.email
    // `auth status` has no plan name; the file's display name is the one Settings shows.
    const label =
      account.label === OAUTH_ACCOUNT_LABEL && profile.plan ? profile.plan : account.label
    const tier = profile.tier
    if (account.label === label && account.email === email && (account.tier ?? null) === tier)
      return
    const before = slot.account
    slot.account = { kind: account.kind, label, email }
    if (tier) slot.account.tier = tier
    this.emit(slot)
    if (accountModelsMayHaveChanged(slot, before, slot.account)) {
      this.scheduleOptionsRefresh(slot)
    }
  }

  private claudeSettingsPath(slot: Slot, env: Env): string {
    const { platform } = this.deps
    const home = this.claudeHome(env)
    return (
      configLocations(
        slot.def.id,
        (name) => getEnv(env, name, platform),
        home,
        platform,
        this.chosenFolder(slot),
      ).find((location) => location.id === 'settings')?.candidates[0] ?? this.settingsFile(slot)
    )
  }

  private async readClaudeUserSettings(slot: Slot, env: Env): Promise<Record<string, unknown>> {
    const settingsFile = this.claudeSettingsPath(slot, env)
    const p = this.deps.platform === 'win32' ? path.win32 : path.posix
    return readClaudeSettingsDir(p.dirname(settingsFile), this.deps.platform)
  }

  private claudeAuthSyncHost(): ClaudeAuthSyncHost {
    return {
      platform: this.deps.platform,
      configWatch: this.configWatch,
      usageLimits: this.usageLimits,
      runProgram: this.deps.runProgram,
      hooks: () => this.hooks,
      startEnv: (slot) => this.startEnv(slot),
      chosenFolder: (slot) => this.chosenFolder(slot),
      claudeHome: (env) => this.claudeHome(env),
      claudeSettingsPath: (slot, env) => this.claudeSettingsPath(slot, env),
      harnessProgram: (id) => this.harnessProgram(id),
      noteNetworkError: (id, error) => this.noteNetworkError(id, error),
      setAccount: (slot, account, options) => this.setAccount(slot, account, options),
      emit: (slot) => this.emit(slot),
    }
  }

  private syncClaudeConfiguredAccount(
    slot: Slot,
    options?: ClaudeConfiguredSyncOptions,
  ): Promise<ClaudeConfiguredSyncResult> {
    return syncClaudeConfiguredAccountHelper(this.claudeAuthSyncHost(), slot, options)
  }

  private codexHome(slot: Slot, env: Env): string {
    const home = this.configWatch.openCodeHome(env)
    const chosen = this.chosenFolder(slot)
    const p = this.deps.platform === 'win32' ? path.win32 : path.posix
    return chosen ? p.resolve(home, chosen) : resolveCodexHome(env, this.deps.platform, home)
  }

  /** The gateway the agent's own configuration names now, for Claude Code and Codex. */
  async configuredGateway(agentId: AgentId): Promise<ConfiguredGateway | null> {
    const slot = this.slots.get(agentId)
    if (!slot || !this.has(agentId) || this.isDisabled(agentId)) return null
    const env = this.startEnv(slot)
    const { platform } = this.deps
    if (slot.def.id === 'codex') return readCodexGateway(this.codexHome(slot, env), env, platform)
    if (slot.def.id !== 'claude-code') return null
    const settings = await this.readClaudeUserSettings(slot, env)
    return configuredClaudeGateway(env, settings, platform, this.claudeSettingsPath(slot, env))
  }

  /** The agents whose own configuration may name a gateway. */
  gatewayAgents(): AgentId[] {
    return [...this.slots.values()]
      .filter(({ def }) => def.id === 'claude-code' || def.id === 'codex')
      .map((slot) => slot.id)
      .filter((id) => this.has(id) && !this.isDisabled(id))
  }

  /** The agent's status goes out again, for what the host adds to it. */
  statusChanged(agentId: AgentId): void {
    const slot = this.slots.get(agentId)
    if (slot) this.emit(slot)
  }

  /** Lets go of the sessions prepared for New session, which listed the models from before. */
  async dropPrepared(agentId: AgentId): Promise<void> {
    if (this.hooks.liveSessions(agentId) > 0) await this.hooks.dropPrepared?.(agentId)
  }

  private codexAuthSyncHost(): CodexAuthSyncHost {
    return {
      platform: this.deps.platform,
      settings: this.deps.settings,
      configWatch: this.configWatch,
      usageLimits: this.usageLimits,
      codexHome: (slot, env) => this.codexHome(slot, env),
      setAccount: (slot, account, options) => this.setAccount(slot, account, options),
      emit: (slot) => this.emit(slot),
    }
  }

  private recordCodexRuntimeAuth(slot: Slot): Promise<void> {
    return recordCodexRuntimeAuthHelper(this.codexAuthSyncHost(), slot)
  }

  private syncCodexLocalAccount(
    slot: Slot,
    options?: CodexLocalSyncOptions,
  ): Promise<CodexLocalSyncResult> {
    return syncCodexLocalAccountHelper(this.codexAuthSyncHost(), slot, options)
  }

  /**
   * Re-evaluates sign-in state and runtime freshness after Kettu writes or clears an agent's
   * managed terminal configuration file (`config.toml` or `settings.json`).
   */
  async terminalConfigChanged(agentId: AgentId, cleared = false): Promise<void> {
    const slot = this.slots.get(agentId)
    if (!slot || !this.has(agentId)) return
    if (slot.def.id === 'claude-code') {
      slot.claudeTokenIdentityAuthoritative = false
      slot.claudeAuthStatusOAuthToken = false
      const synced = await this.syncClaudeConfiguredAccount(slot, {
        clearWhenRemoved: cleared,
        reconcileRuntime: true,
      })
      if (!synced.configured && cleared) {
        await this.readClaudeAuthStatus(slot, { force: true, reportSignedOut: false }).catch(
          () => {},
        )
      }
      return
    }
    if (slot.def.id !== 'codex') return
    await this.syncCodexLocalAccount(slot, {
      clearGatewayWhenRemoved: cleared,
      reconcileRuntime: true,
    })
  }

  /**
   * Asks Claude Code's own `auth status` for its account, at most once a minute unless forced.
   * Non-subscription sign-ins (gateway, API key, external provider) update the slot whenever they
   * differ; signed-out (`none`) is only applied when `reportSignedOut` is set (e.g. from Settings
   * refreshAccount) so silent probes never prompt sign-in for unused agents. Never rejects.
   */
  private readClaudeAuthStatus(
    slot: Slot,
    options?: { force?: boolean; reportSignedOut?: boolean },
  ): Promise<void> {
    if (slot.def.id !== 'claude-code' || !this.has(slot.id) || this.isDisabled(slot.id)) {
      return Promise.resolve()
    }
    const force = options?.force === true
    if (options?.reportSignedOut) slot.claudeAuthStatusReportSignedOut = true
    if (slot.claudeAuthStatusRun) return slot.claudeAuthStatusRun
    if (!force && Date.now() - slot.claudeAuthStatusReadAt < this.timings.limitsMs) {
      slot.claudeAuthStatusReportSignedOut = false
      return Promise.resolve()
    }
    slot.claudeAuthStatusRun = readClaudeAuthStatusOnce(this.claudeAuthSyncHost(), slot)
      .catch((error: unknown) => {
        const message = (error as Error).message
        this.deps.diagnostics.log('warn', `${slot.name}: its auth status was not read: ${message}`)
      })
      .finally(() => {
        slot.claudeAuthStatusRun = null
        slot.claudeAuthStatusReportSignedOut = false
      })
    return slot.claudeAuthStatusRun
  }

  private isOfficialDisabled(agentId: AgentId): boolean {
    return this.deps.isOfficialDisabled?.(agentId) === true
  }

  private hasUsableBoundProvider(agentId: AgentId): boolean {
    return this.deps.hasUsableBoundProvider?.(agentId) === true
  }

  /** Re-emits agent statuses whose bound Model API provider availability changed. */
  refreshProviderStates(agentId?: AgentId): void {
    const targets = agentId !== undefined ? [this.slots.get(agentId)] : [...this.slots.values()]
    for (const slot of targets) {
      if (!slot) continue
      if (agentStatusBroadcastKey(this.status(slot.id)) !== slot.lastStatus) {
        this.emit(slot)
      }
    }
  }

  private clearOfficialLimits(slot: Slot): void {
    slot.limits.clear()
    slot.limitsReadAt = 0
    this.usageLimits.resetLimitsBackoff(slot)
    this.usageLimits.clearLimitsError(slot)
    this.usageLimits.clearAntigravityLimitsDeferred(slot)
    slot.balances = []
    if (slot.def.id === 'deepseek') {
      slot.balance = null
      slot.balanceReadAt = 0
      slot.balanceRoute = null
    }
    if (slot.def.id === 'opencode') {
      slot.providersReadAt = 0
      slot.providersNextReadAt = 0
      slot.providersError = null
      slot.providers = slot.providers.map((provider) =>
        provider.usage !== null ? { ...provider, usage: null } : provider,
      )
    }
    if (slot.resetsRetry) {
      clearTimeout(slot.resetsRetry)
      slot.resetsRetry = null
    }
    slot.resets = null
    slot.resetsError = null
    slot.resetsReadAt = 0
    this.resetCodexCreditsTracking(slot)
  }

  /** Clears cached official plan limits when disabled and refreshes emitted agent status. */
  officialDisabledChanged(agentId: AgentId, disabled: boolean): void {
    const slot = this.slots.get(agentId)
    if (!slot) return
    if (disabled) {
      this.clearOfficialLimits(slot)
      if (
        agentStatusBroadcastKey(this.status(slot.id)) !== slot.lastStatus ||
        rememberedJson(slot, true) !== slot.remembered
      ) {
        this.emit(slot)
      }
      return
    }
    if (JSON.stringify(this.status(slot.id)) !== slot.lastStatus) {
      this.emit(slot)
    }
  }

  /** The plan limits the agent reported last, one per window. */
  limitsOf(agentId: AgentId): PlanLimit[] {
    if (this.isOfficialDisabled(agentId)) return []
    return [...(this.slots.get(agentId)?.limits.values() ?? [])]
  }

  setLimit(agentId: AgentId, limit: PlanLimit): void {
    const slot = this.slots.get(agentId)
    if (
      !slot ||
      throughGateway(slot) ||
      runsOnOldAccount(slot) ||
      this.isOfficialDisabled(agentId)
    ) {
      return
    }
    const before = slot.limits.get(limit.window)
    // Claude Code often reports a window without its utilization; the use `/usage` read for the
    // same period still holds. `/usage` gives the reset to the minute, the events to the second.
    const samePeriod =
      before?.resetsAt != null &&
      limit.resetsAt !== null &&
      Math.abs(before.resetsAt - limit.resetsAt) < 60_000
    const keep = limit.usedPercent === null && before?.usedPercent != null && samePeriod
    let next = keep ? { ...limit, usedPercent: before.usedPercent } : limit
    const keepExtraUsage =
      before?.extraUsage === true &&
      !next.extraUsage &&
      next.state === 'reached' &&
      (before.resetsAt === null || before.resetsAt > next.observedAt) &&
      (samePeriod || before.resetsAt === null || limit.resetsAt === null)
    if (keepExtraUsage) next = { ...next, extraUsage: true }
    slot.limits.set(limit.window, next)
    if (slot.def.id === 'codex') {
      const current = [...slot.limits.values()]
      const pruned = pruneStaleCodexSpendLimits(current, {
        olderThanObservedAt: limit.observedAt,
      })
      if (pruned.length !== current.length) {
        slot.limits = new Map(pruned.map((item) => [item.window, item]))
      }
      this.syncCodexExhaustionReset(slot)
    }
    this.emit(slot)
  }

  private resetCodexCreditsTracking(slot: Slot): void {
    slot.codexCreditsState = 'unknown'
    slot.codexCreditsObservedAt = 0
    slot.codexWhamAllowedObserved = false
    slot.codexExtraUsageConfirmedByTurnAt = 0
    slot.codexTurnRefreshAt = 0
  }

  private revokeCodexExtraUsage(slot: Slot, now: number): void {
    slot.codexExtraUsageConfirmedByTurnAt = 0
    this.dropExtraUsage(slot, now)
  }

  /** The vendor refused a request: extra usage covers none of the used-up windows any more. */
  private dropExtraUsage(slot: Slot, now: number): void {
    let changed = false
    for (const [window, limit] of slot.limits) {
      if (!limit.extraUsage) continue
      const next = { ...limit, observedAt: Math.max(limit.observedAt, now) }
      delete next.extraUsage
      slot.limits.set(window, next)
      changed = true
    }
    if (changed) this.emit(slot)
  }

  private syncCodexExhaustionReset(slot: Slot): void {
    if (slot.def.id !== 'codex') return
    const anyExhausted = [...slot.limits.values()].some(
      (limit) => isIncludedPlanLimit(limit) && isExhaustedPlanLimit(limit),
    )
    if (!anyExhausted) {
      slot.codexWhamAllowedObserved = false
      slot.codexExtraUsageConfirmedByTurnAt = 0
    }
  }

  /**
   * Records a completed official Codex turn that produced output or consumed tokens.
   * When an included window governing the session's model is still marked exhausted and credits
   * were not freshly reported unavailable during this turn, marks that window covered by extra
   * usage and triggers a background quota refresh if credit availability has not been confirmed.
   */
  noteCodexTurnSucceeded(
    agentId: AgentId,
    details: { model?: ConfigOption; turnStartedAt: number; now?: number },
  ): void {
    const slot = this.slots.get(agentId)
    if (
      !slot ||
      slot.def.id !== 'codex' ||
      throughGateway(slot) ||
      codexWithoutChatGptAuth(slot) ||
      details.turnStartedAt < slot.accountMovedAt ||
      this.isOfficialDisabled(agentId)
    ) {
      return
    }
    const now = details.now ?? Date.now()
    const matching = limitsForModel([...slot.limits.values()], details.model)
    const exhausted = matching.filter(
      (limit) =>
        isIncludedPlanLimit(limit) &&
        isExhaustedPlanLimit(limit) &&
        (limit.resetsAt === null || limit.resetsAt > now),
    )
    if (exhausted.length === 0) return

    const hasPositiveBalance = slot.balances.some((item) => item.amount > 0)
    const creditsFreshlyUnavailable =
      slot.codexCreditsState === 'unavailable' &&
      !hasPositiveBalance &&
      slot.codexCreditsObservedAt >= details.turnStartedAt
    if (creditsFreshlyUnavailable) return

    let changed = false
    for (const limit of exhausted) {
      if (limit.extraUsage) continue
      slot.limits.set(limit.window, {
        ...limit,
        state: 'reached',
        extraUsage: true,
        observedAt: Math.max(limit.observedAt, now),
      })
      changed = true
    }
    slot.codexExtraUsageConfirmedByTurnAt = now
    if (changed) this.emit(slot)

    const creditsConfirmed = slot.codexCreditsState === 'available' || hasPositiveBalance
    if (!creditsConfirmed && slot.runtime && now - slot.codexTurnRefreshAt >= 30_000) {
      slot.codexTurnRefreshAt = now
      slot.resetsReadAt = 0
      void this.usageLimits.refreshLimits(agentId, { force: true }).catch(() => {})
    }
  }

  /**
   * Notes that the backend rejected a turn for quota or credit exhaustion, revoking active
   * extra-usage coverage for harnesses that track it.
   */
  noteLimitRejected(agentId: AgentId, now = Date.now()): void {
    const slot = this.slots.get(agentId)
    if (!slot || throughGateway(slot) || this.isOfficialDisabled(agentId)) return
    if (slot.def.id === 'codex') {
      if (codexWithoutChatGptAuth(slot)) return
      this.revokeCodexExtraUsage(slot, now)
      if (slot.runtime && now - slot.codexTurnRefreshAt >= 30_000) {
        slot.codexTurnRefreshAt = now
        slot.resetsReadAt = 0
        void this.usageLimits.refreshLimits(agentId, { force: true }).catch(() => {})
      }
      return
    }
    if (slot.def.id === 'cursor') {
      slot.cursorRefused = { left: slot.cursorExtraLeft }
      this.dropExtraUsage(slot, now)
    }
  }

  private resetCursorExtraUsage(slot: Slot): void {
    slot.cursorExtraLeft = null
    slot.cursorRefused = null
    slot.cursorUsedUpSince.clear()
    slot.cursorAutoModels = null
  }

  /**
   * Records a Cursor turn that was answered: the used-up windows its model counts in, used up
   * before the turn started, are covered by on-demand spending.
   */
  noteCursorTurnSucceeded(
    agentId: AgentId,
    details: { model?: ConfigOption; turnStartedAt: number; now?: number },
  ): void {
    const slot = this.slots.get(agentId)
    if (!slot || slot.def.id !== 'cursor' || throughGateway(slot)) return
    if (this.isOfficialDisabled(agentId) || details.turnStartedAt < slot.accountMovedAt) return
    const now = details.now ?? Date.now()
    const pool = cursorPoolOf(details.model?.value, slot.cursorAutoModels)
    const proven = [...slot.limits.values()].filter(
      (limit) =>
        isExhaustedPlanLimit(limit) &&
        ((limit.window !== 'auto' && limit.window !== 'other_models') || limit.window === pool) &&
        (slot.cursorUsedUpSince.get(limit.window) ?? limit.observedAt) <= details.turnStartedAt,
    )
    if (proven.length === 0) return
    slot.cursorRefused = null
    let changed = false
    for (const limit of coverWithExtraUsage(proven, now)) {
      if (limit === slot.limits.get(limit.window)) continue
      slot.limits.set(limit.window, { ...limit, observedAt: Math.max(limit.observedAt, now) })
      changed = true
    }
    if (changed) this.emit(slot)
  }

  /** The plan accepts requests again: a window's block is over unless the window is full. */
  allowLimits(agentId: AgentId): void {
    const slot = this.slots.get(agentId)
    if (!slot || this.isOfficialDisabled(agentId)) return
    let changed = false
    for (const [window, limit] of slot.limits) {
      const allowed = allowedLimit(limit)
      if (allowed === limit) continue
      slot.limits.set(window, allowed)
      changed = true
    }
    if (changed) this.emit(slot)
  }

  /** Extra usage starts or stops covering the plan's used-up windows, as an event says. */
  setExtraUsage(agentId: AgentId, inUse: boolean): void {
    const slot = this.slots.get(agentId)
    if (!slot || this.isOfficialDisabled(agentId)) return
    if (!inUse && slot.def.id === 'codex') slot.codexExtraUsageConfirmedByTurnAt = 0
    const before = [...slot.limits.values()]
    const now = Date.now()
    const after = inUse ? coverWithExtraUsage(before, now) : endExtraUsage(before, now)
    if (after.length === before.length && after.every((limit, i) => limit === before[i])) return
    slot.limits = new Map(after.map((limit) => [limit.window, limit]))
    this.emit(slot)
  }

  /**
   * Notes a session of the agent opening until `start` settles. Meanwhile the agent's own reads
   * wait when each session runs in a process of its own, so they do not compete with the
   * session's start.
   */
  whileOpening<T>(agentId: AgentId, start: Promise<T>): Promise<T> {
    const slot = this.slots.get(agentId)
    if (!slot) return start
    const settled = start.then(
      () => {},
      () => {},
    )
    slot.openings.add(settled)
    void settled.then(() => slot.openings.delete(settled))
    return start
  }

  /** Waits for the agent's sessions that are opening now, at most `openingWaitMs`. */
  private async afterOpenings(slot: Slot): Promise<void> {
    if (!runsPerSession(slot.def) || slot.openings.size === 0) return
    let timer: ReturnType<typeof setTimeout> | null = null
    await Promise.race([
      Promise.all(slot.openings),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.timings.openingWaitMs)
      }),
    ])
    if (timer) clearTimeout(timer)
  }

  /**
   * Reads the current use of every plan limit from the agent's report (`/usage`, `/status`), at
   * most once a minute, starting the agent if needed; the windows arrive in its status. Rate-limit
   * events report a window only when it changes, so without this most windows would stay unknown.
   */
  refreshLimits(
    agentId: AgentId,
    options?: { force?: boolean; probePlan?: boolean; skipCooldown?: boolean },
  ): Promise<void> {
    return this.usageLimits.refreshLimits(agentId, options)
  }

  /** Whether the agent tells its plan limits: from its connection, or from its report. */
  hasLimits(agentId: AgentId): boolean {
    return this.usageLimits.hasLimits(agentId)
  }

  /** Whether the agent tells what fills a session's context: from its connection, or its report. */
  hasContext(agentId: AgentId): boolean {
    return this.usageLimits.hasContext(agentId)
  }

  /**
   * Spends one of Codex's reset credits, which cannot be undone, then reads the windows and the
   * credits again: both changed with it, so neither is edited here.
   */
  spendReset(
    agentId: AgentId,
    creditId: string,
    requestId: string,
  ): Promise<{ code: ResetSpendCode }> {
    return this.usageLimits.spendReset(agentId, creditId, requestId)
  }

  /**
   * The account the default Antigravity agent's shared sign-in was changed to outside Kettu, until
   * the user accepts it with `accept`; null when it is the one they know. An agent with a sign-in
   * of its own never has one. Clients ask before they send a message.
   */
  checkSharedAccount(agentId: AgentId, accept?: string): Promise<string | null> {
    return this.usageLimits.checkSharedAccount(agentId, accept)
  }

  private flushPendingAntigravityOptions(slot: Slot): void {
    if (this.stopped || slot.def.id !== 'antigravity') return
    const targetHome = pathKey(this.usageLimits.antigravityHome(slot).home, this.deps.platform)
    for (const candidate of this.slots.values()) {
      if (candidate.def.id !== 'antigravity' || !candidate.agyOptionsRefreshPending) continue
      if (
        pathKey(this.usageLimits.antigravityHome(candidate).home, this.deps.platform) !== targetHome
      )
        continue
      if (this.usageLimits.antigravityBusy(candidate)) continue
      candidate.agyOptionsRefreshPending = false
      this.scheduleOptionsRefresh(candidate)
    }
  }

  /**
   * Schedules a background options re-read after a meaningful account or subscription-plan change
   * on a signed-in running agent. Coalesces concurrent requests so an in-flight read runs one
   * fresh follow-up instead of looping or dropping the newer plan's model list.
   */
  private scheduleOptionsRefresh(slot: Slot): void {
    if (this.stopped || !this.has(slot.id) || this.isDisabled(slot.id)) return
    if (slot.signIn === 'required') return
    if (slot.def.id === 'antigravity' && this.usageLimits.antigravityBusy(slot)) {
      slot.agyOptionsRefreshPending = true
      return
    }
    if (!slot.runtime) {
      if (slot.starting) slot.optionsRefreshPending = true
      return
    }
    if (!this.configWatch.canReadRuntimeOptions(slot.runtime)) return
    if (slot.optionsRun) {
      slot.optionsRefreshPending = true
      return
    }
    void this.readOptions(slot.id)
  }

  /**
   * Reads a running agent's config options for the agent menu again, from `session/new` in a
   * hidden session in `folder`, or in the hidden folder, that is removed at once. An agent that is
   * not running is not started for it, and only one whose hidden sessions can be removed without
   * a trace is read. Never rejects: a failure, or no answer within `optionsMs`, is logged.
   */
  readOptions(agentId: AgentId, folder?: string): Promise<void> {
    const slot = this.slot(agentId)
    slot.optionsRun ??= this.openForOptions(slot, folder)
      .then(() => {})
      .finally(() => {
        slot.optionsRun = null
        if (slot.optionsRefreshPending) {
          slot.optionsRefreshPending = false
          this.scheduleOptionsRefresh(slot)
        }
      })
    return slot.optionsRun
  }

  /**
   * The config options a hidden session in `folder` reports now, starting the agent when it is
   * not running. Null when it reads none unprompted, must sign in, answered nothing in time or
   * failed; a failure is logged.
   */
  async readConfig(agentId: AgentId, folder: string): Promise<ConfigOption[] | null> {
    if (!this.has(agentId) || this.isDisabled(agentId)) return null
    const slot = this.slots.get(agentId)
    if (!slot) return null
    await slot.optionsRun?.catch(() => {})
    await slot.firstOptionsRun?.catch(() => {})
    return this.openForOptions(slot, folder, true)
  }

  private async openForOptions(
    slot: Slot,
    folder: string | undefined,
    start = false,
  ): Promise<ConfigOption[] | null> {
    const agentId = slot.id
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    await this.afterOpenings(slot)
    // A limits report running meanwhile reads them too.
    await limitsUnderWay(slot)?.catch(() => {})
    if (slot.signIn === 'required' && slot.def.id !== 'droid') return null
    if (slot.def.id === 'antigravity' && this.usageLimits.antigravityBusy(slot)) {
      // Spawning a temporary hidden `agy acp` process in the shared `appDataDir` while active
      // turns or subagents are running triggers startup SQLite recovery on
      // `conversation_summaries.db`. Defer until the Antigravity home becomes idle.
      slot.agyOptionsRefreshPending = true
      return null
    }
    const putBack = this.configWatch.beforeOptionsStart(slot)
    const wasRunning = Boolean(slot.runtime)
    const freshness = optionsFreshnessOf(slot.def)
    const ctx = this.configWatch.freshnessContext()
    let check: OptionsFreshnessCheck | null = null
    let shouldStart = start
    let autoStartedForConfig = false
    try {
      if (freshness.readBackground) {
        return await freshness.readBackground(ctx, slot, { start, log })
      }
      check = freshness.inspect ? await freshness.inspect(ctx, slot, folder) : null
      if (check?.needsRead) {
        if (freshness.reconcile) {
          const action = await freshness.reconcile(ctx, slot, folder, check, {
            mode: 'background',
            start,
          })
          if (action === 'defer') return null
        }
        if (!slot.runtime && (await this.configWatch.canStartOpenCodeForRefresh(slot))) {
          shouldStart = true
          autoStartedForConfig = !start
        }
      }
      const runtime = shouldStart ? await this.ensureReady(agentId) : this.runtime(agentId)
      if (!runtime?.connection.unpromptedSessions) {
        return runtime
          ? this.configWatch.readInitOrMarkUnread(slot, runtime, folder, check, 'background')
          : null
      }
      if (check?.list?.stale) await runtime.connection.refreshModels?.()
      const config = await this.readInHiddenSession(slot, runtime, log, folder, {
        retryDegradedAgy: slot.def.id === 'antigravity',
        externalConfigChanged: Boolean(check?.externalConfigChanged),
      })
      if (config && config.length > 0) {
        await freshness.record?.(ctx, slot, folder, check, config)
      } else {
        await freshness.unread?.(ctx, slot, check, config ? 'empty' : 'error_or_null', 'background')
      }
      return config
    } catch (error) {
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        await freshness.unread?.(ctx, slot, check, 'auth_required', 'background')
        if (await this.checkProxyUnreachable(agentId, error)) {
          slot.proxySuppressedAuth = true
          return null
        }
        this.authRequired(agentId, { error })
        return null
      }
      this.noteNetworkError(agentId, error)
      await freshness.unread?.(ctx, slot, check, 'error_or_null', 'background')
      // A background config-change refresh (e.g. mid-edit invalid JSON) must not wedge the slot
      // in `failed` and block subsequent refreshes once the user saves valid config.
      if (autoStartedForConfig) putBack()
      log(`could not read its options: ${agentError(error).message}`)
      return null
    } finally {
      if (
        autoStartedForConfig &&
        !wasRunning &&
        slot.runtime &&
        liveSessionCount(slot, this.hooks) === 0
      ) {
        this.sessionsChanged(agentId)
      }
    }
  }

  /**
   * Reads the config options of an agent none are cached for, for the agent menu while New
   * session has no folder or for a newly opened agent settings page: starts the agent if it is not
   * running, installing what its first start needs, then reads them as readOptions does in the
   * hidden folder. Unlike readOptions it rejects with the reason, which the menu shows. Concurrent
   * callers share a single in-flight probe. An agent that must sign in first, or whose hidden
   * sessions would leave a trace, is not read.
   */
  readFirstOptions(agentId: AgentId, force = false): Promise<void> {
    if (this.isDisabled(agentId)) return Promise.resolve()
    const slot = this.slot(agentId)
    slot.firstOptionsRun ??= this.runReadFirstOptions(slot, force).finally(() => {
      slot.firstOptionsRun = null
    })
    return slot.firstOptionsRun
  }

  private async runReadFirstOptions(slot: Slot, force: boolean): Promise<void> {
    const agentId = slot.id
    const known = (): boolean => !force && this.hooks.optionsKnown(agentId)
    const wasKnown = this.hooks.optionsKnown(agentId)
    const freshness = optionsFreshnessOf(slot.def)
    const ctx = this.configWatch.freshnessContext()
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    if (freshness.readFirst) {
      await freshness.readFirst(ctx, slot, { force, known, log })
      return
    }
    let check: OptionsFreshnessCheck | null = freshness.inspect
      ? await freshness.inspect(ctx, slot, undefined)
      : null
    if (check?.needsRead && freshness.reconcile) {
      await freshness.reconcile(ctx, slot, undefined, check, { mode: 'first', start: true })
    }
    const putBack = this.configWatch.beforeOptionsStart(slot)
    const runtime = await this.ensureReady(agentId).catch(async (error: unknown) => {
      // The kept options still serve, and are read again after a while.
      if (known()) {
        putBack()
        await freshness.unread?.(ctx, slot, check, 'start_failed', 'first')
      }
      throw error
    })
    await this.afterOpenings(slot)
    await limitsUnderWay(slot)?.catch(() => {})
    await slot.optionsRun?.catch(() => {})
    if (check && freshness.reinspectAfterStart) {
      check = await freshness.reinspectAfterStart(ctx, slot, check)
    }
    if (!wasKnown && this.hooks.optionsKnown(agentId) && !check?.needsRead) {
      return
    }
    if (slot.signIn === 'required') return
    if (
      slot.def.id === 'antigravity' &&
      this.usageLimits.antigravityBusy(slot) &&
      this.hooks.optionsKnown(agentId)
    ) {
      slot.agyOptionsRefreshPending = true
      return
    }
    if (!runtime.connection.unpromptedSessions) {
      await this.configWatch.readInitOrMarkUnread(slot, runtime, undefined, check, 'first')
      return
    }
    let read: ConfigOption[] | null
    try {
      if (force || check?.list?.stale) await runtime.connection.refreshModels?.()
      read = await this.readInHiddenSession(slot, runtime, log, undefined, {
        retryDegradedAgy: slot.def.id === 'antigravity',
        externalConfigChanged: Boolean(check?.externalConfigChanged),
      })
    } catch (error) {
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        await freshness.unread?.(ctx, slot, check, 'auth_required', 'first')
        if (await this.checkProxyUnreachable(agentId, error)) {
          slot.proxySuppressedAuth = true
          throw new HostError('agent_error', agentError(error).message)
        }
        this.authRequired(agentId, { error })
        return
      }
      this.noteNetworkError(agentId, error)
      await freshness.unread?.(ctx, slot, check, 'error_or_null', 'first')
      throw agentError(error)
    }
    if (!read) {
      await freshness.unread?.(ctx, slot, check, 'error_or_null', 'first')
      throw new HostError(
        'agent_unavailable',
        t('agent.noOptions', {
          agent: slot.name,
          seconds: String(this.timings.optionsMs / 1000),
        }),
      )
    }
    if (read.length > 0) {
      await freshness.record?.(ctx, slot, undefined, check, read)
    } else {
      await freshness.unread?.(ctx, slot, check, 'empty', 'first')
    }
  }

  private inspectKiroToken(slot: Slot): Promise<KiroTokenState> {
    return inspectKiroTokenState({
      env: this.deps.env.agentEnv(slot.id),
      home: this.deps.homeDir ?? os.homedir(),
      platform: this.deps.platform,
      now: Date.now(),
    })
  }

  /**
   * `session/new` in the folder, bounded by `optionsMs`, then the session's removal. The options
   * it answered with, or null when no answer came in time.
   */
  private async readInHiddenSession(
    slot: Slot,
    runtime: AgentRuntime,
    log: (message: string) => void,
    folder: string | undefined,
    options?: {
      allowAgyShrink?: boolean
      retryDegradedAgy?: boolean
      externalConfigChanged?: boolean
      limitsSnapshot?: readonly PlanLimit[]
      limitsAuthoritative?: boolean
    },
  ): Promise<ConfigOption[] | null> {
    const agentId = slot.id
    const isAgy = slot.def.id === 'antigravity'
    const isKiro = slot.def.id === 'kiro'
    const remove = (sessionId: string): Promise<void> =>
      runtime.connection.removeHidden(sessionId, (message) =>
        log(`could not remove the session its options were read in: ${message}`),
      )
    const dir = folder ?? this.deps.reportsDir
    if (!folder) await mkdir(dir, { recursive: true })

    const limitsBefore = options?.limitsSnapshot ?? [...slot.limits.values()]
    const limitsAuthoritative = options?.limitsAuthoritative === true
    const cachedConfig = isAgy || isKiro ? (this.hooks.optionsMeta?.(agentId)?.config ?? []) : []
    const kiroTokenBefore = isKiro ? await this.inspectKiroToken(slot) : null
    const kiroHasMultiCache = isKiro && kiroModelChoices(cachedConfig).length >= 2
    const kiroCouldCollapse = isKiro && (kiroHasMultiCache || kiroTokenBefore === 'renewal_due')
    const beforePlan =
      isAgy && slot.account?.kind === 'account'
        ? { label: slot.account.label, tier: slot.account.tier ?? null }
        : null
    const beforeEmail =
      isAgy && slot.account?.kind === 'account'
        ? (slot.account.email ?? slot.agyEmail)
        : slot.agyEmail
    const epochBefore = slot.agyStateEpoch
    const maxAttempts =
      (isAgy && options?.retryDegradedAgy === true && runtime.init.capabilities.closeSession) ||
      kiroCouldCollapse
        ? 2
        : 1

    const releaseHidden = runtime.beginHiddenSession?.()
    if (isAgy) slot.agyProbingOptions = true
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const opening = runtime.connection.newSession(dir, { hidden: 'options' })
        let timer: ReturnType<typeof setTimeout> | null = null
        const setup = await Promise.race([
          opening,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), this.timings.optionsMs)
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer)
        })
        if (!setup) {
          log(`gave no options within ${this.timings.optionsMs / 1000} s`)
          // A late answer still opened a session, which goes like any other.
          void opening.then(
            (late) => remove(late.sessionId),
            () => {},
          )
          return null
        }

        let effectiveConfig = setup.config
        let kiroWillRetry = false
        let kiroCollapsedKeepCache = false
        let allowKiroShrink = false
        let kiroTokenAfter: KiroTokenState | null = null

        const emptyAgyConfig =
          isAgy &&
          (hasEmptyAgyModelTable(setup.config, { requireModelOption: true }) ||
            runtime.connection.isAgySessionPoisoned?.(setup.sessionId) === true)
        const afterPlan =
          isAgy && slot.account?.kind === 'account'
            ? { label: slot.account.label, tier: slot.account.tier ?? null }
            : null
        const planTierChanged =
          isAgy &&
          beforePlan !== null &&
          afterPlan !== null &&
          beforePlan.label !== '' &&
          afterPlan.label !== '' &&
          beforePlan.label !== afterPlan.label
        const effectiveLimits =
          slot.limits.size > 0
            ? [...slot.limits.values()]
            : limitsAuthoritative || !planTierChanged
              ? limitsBefore
              : []
        const limitsExpectMultiple =
          isAgy &&
          (limitsAuthoritative || !planTierChanged) &&
          antigravityLimitsExpectMultipleModels(effectiveLimits)
        const allowShrink =
          isAgy &&
          (options?.allowAgyShrink === true ||
            slot.agyOptionsAllowShrink ||
            (planTierChanged && !limitsExpectMultiple))
        const contradictsLimits =
          isAgy &&
          !emptyAgyConfig &&
          limitsExpectMultiple &&
          validAgyModelChoices(setup.config).length <= 1
        const suspiciousShrink =
          isAgy &&
          !emptyAgyConfig &&
          !allowShrink &&
          isSuspiciousAgyModelShrink(cachedConfig, setup.config)
        let willRetry =
          (emptyAgyConfig || contradictsLimits || suspiciousShrink) &&
          attempt + 1 < maxAttempts &&
          !this.stopped &&
          !runtime.connection.isClosed &&
          !this.usageLimits.antigravityBusy(slot)

        const emptyDevinModels = slot.def.id === 'devin' && !hasModelOption(setup.config)

        try {
          if (this.usageLimits.droid.isStaleRuntime(slot, runtime)) return null
          if (
            isKiro &&
            (isKiroCollapsedModelList(cachedConfig, effectiveConfig) ||
              (kiroTokenBefore === 'renewal_due' && kiroModelChoices(effectiveConfig).length <= 1))
          ) {
            if (attempt + 1 < maxAttempts && !this.stopped && !runtime.connection.isClosed) {
              const justStarted =
                slot.startedAt > 0 && Date.now() - slot.startedAt < this.timings.kiroStartupWindowMs
              const rawWaitMs =
                kiroTokenBefore === 'renewal_due' || justStarted
                  ? this.timings.kiroRefreshWaitMs
                  : Math.min(this.timings.kiroRefreshWaitMs, 500)
              const waited = await waitForKiroModelRefresh({
                agentId,
                sessionId: setup.sessionId,
                projectPath: dir,
                platform: this.deps.platform,
                initialConfig: effectiveConfig,
                connection: runtime.connection,
                tokenBefore: kiroTokenBefore,
                inspectToken: () => this.inspectKiroToken(slot),
                timeoutMs: Math.min(rawWaitMs, this.timings.optionsMs),
                pollMs: this.timings.kiroTokenPollMs,
                isStopped: () => this.stopped,
              })
              if (waited.kind === 'updated') {
                effectiveConfig = waited.config
              } else {
                kiroTokenAfter = waited.tokenState
                kiroWillRetry = !this.stopped && !runtime.connection.isClosed
              }
            } else {
              kiroTokenAfter = await this.inspectKiroToken(slot)
              const modelCount = kiroModelChoices(effectiveConfig).length
              if (
                modelCount === 0 ||
                kiroTokenAfter === 'renewal_due' ||
                kiroTokenAfter === 'expired'
              ) {
                kiroCollapsedKeepCache = true
              } else {
                allowKiroShrink = true
              }
            }
          }
          if (kiroWillRetry) willRetry = true

          // Signed out or offline, OMP and an agent nobody checked list no models: what is kept stays.
          const lostModels =
            (!checkedHidden(slot.def.id) || slot.def.id === 'omp') &&
            !hasModelOption(effectiveConfig) &&
            this.hooks.optionsMeta?.(agentId)?.hasModelOption === true

          if (willRetry) {
            log(
              emptyAgyConfig
                ? 'hidden session returned an empty or missing model table; retrying once'
                : 'hidden session returned a degraded single-model list; retrying once',
            )
          } else if (emptyAgyConfig) {
            log('hidden session returned an empty or missing model table; keeping cached options')
          } else if (suspiciousShrink || kiroCollapsedKeepCache) {
            log('hidden session returned a degraded single-model subset; keeping cached options')
          } else if (emptyDevinModels || lostModels) {
            log('hidden session returned no selectable models; keeping cached options')
          } else {
            slot.agyOptionsRefreshPending = false
            slot.agyOptionsAllowShrink = false
            if (isAgy && !contradictsLimits) {
              slot.agyStaleCatalogProbedSignature = null
            }
            if (effectiveConfig.length > 0) {
              // In Kettu's own folder a new default is the vendor's, not a change of the user's.
              const keepChoices =
                !folder && optionsFreshnessOf(slot.def).keepDefaultFolderChoices === true
              const seenOptions = {
                ...(allowShrink ? { allowAgyShrink: true } : {}),
                ...(allowKiroShrink ? { allowKiroShrink: true } : {}),
                ...(options?.externalConfigChanged ? { externalConfigChanged: true } : {}),
                ...(keepChoices ? { keepChoices } : {}),
              }
              this.hooks.optionsSeen(
                agentId,
                effectiveConfig,
                dir,
                setup.modelLevels,
                setup.modelSpeeds,
                seenOptions,
              )
            }
          }
          if (!willRetry && !emptyDevinModels && !kiroCollapsedKeepCache) this.signedIn(agentId)
        } finally {
          const removing = remove(setup.sessionId)
          slot.optionsRemoval = removing
          try {
            await removing
          } finally {
            slot.optionsRemoval = null
          }
        }

        if (willRetry) continue

        if (isKiro && slot.limitsAwaitRun && !kiroCollapsedKeepCache && !this.stopped) {
          const tokenNow = kiroTokenAfter ?? (await this.inspectKiroToken(slot))
          if (tokenNow === 'live') {
            slot.limitsReadAt = 0
            void this.usageLimits.refreshLimits(slot.id).catch(() => {})
          }
        }

        if (isAgy && slot.agyStateEpoch !== epochBefore && slot.signIn !== 'required') {
          await this.usageLimits.syncAntigravityIdentity(slot)
          if (
            slot.limits.size === 0 &&
            !slot.limitsRun &&
            limitsBefore.length > 0 &&
            beforeEmail !== null &&
            slot.agyEmail === beforeEmail &&
            !throughGateway(slot) &&
            !this.isOfficialDisabled(slot.id)
          ) {
            slot.limits = new Map(limitsBefore.map((item) => [item.window, item]))
            this.emit(slot)
          }
        }

        if (emptyAgyConfig) {
          releaseHidden?.()
          if (!runtime.init.capabilities.closeSession) {
            await this.recycleUnhealthy(agentId, 'empty model table on hidden session/new').catch(
              () => {},
            )
          }
          return []
        }
        if (suspiciousShrink) {
          slot.agyOptionsRefreshPending = false
          return []
        }
        if (kiroCollapsedKeepCache) return []
        return effectiveConfig
      }
      return null
    } finally {
      releaseHidden?.()
      if (isAgy) slot.agyProbingOptions = false
    }
  }

  /**
   * Returns true when `agentId`'s cached model options are stale because an external config file
   * changed (OpenCode/Codex/Claude/Hermes) or a non-config-watched agent's binary/cache aged out.
   */
  hasStaleConfigOptions(agentId: AgentId, folder?: string): Promise<boolean> {
    return this.configWatch.hasStaleConfigOptions(agentId, folder)
  }

  /**
   * Triggers non-blocking option refreshes for slots with changed external configs or stale cached
   * model lists (bounded concurrency for generic non-running agents).
   */
  refreshStaleConfigOptions(): Promise<void> {
    return this.configWatch.refreshStaleConfigOptions()
  }

  refreshOptions(agentId: AgentId): Promise<OptionsRefresh> {
    return this.configWatch.refreshOptions(agentId)
  }

  /**
   * 在创建或复用会话前将 `agentId` 的运行态与外部配置变更对齐：
   * 空闲时清理预备草稿并按需重启连接，忙碌时延后刷新/重启并避免打断进行中的会话。
   */
  syncExternalConfig(agentId: AgentId, folder?: string): Promise<boolean> {
    return this.configWatch.syncExternalConfig(agentId, folder)
  }

  /** 在观测到最新会话选项后记录当前外部配置指纹，并持久化到 agent-options.json。 */
  noteOptionsObserved(agentId: AgentId, folder?: string): Promise<void> {
    return this.configWatch.noteOptionsObserved(agentId, folder)
  }

  /**
   * Watches OpenCode's user config directories for installed OpenCode agents so editing
   * `opencode.json(c)` refreshes cached models automatically even without a prepared session.
   */
  startOpenCodeConfigWatch(): void {
    this.configWatch.startOpenCodeConfigWatch()
    this.configWatch.startListWatch()
  }

  /** Where the agent reads its configuration and which CLI its adapter runs, for its page. */
  async details(agentId: AgentId): Promise<AgentDetails> {
    const slot = this.slot(agentId)
    await this.detectAll()
    const { launch, id: harnessId } = slot.def
    const adapter = slot.h.detection?.state === 'available' ? slot.h.detection.adapter : null
    const chosen = this.chosenFolder(slot)
    const inUse = adapter?.current?.dir ?? adapter?.fallback?.dir
    const fallbackDir = adapter
      ? path.join(this.deps.adaptersDir, harnessId, adapter.version)
      : null
    return readAgentDetails(harnessId, {
      getEnv: (name) => this.deps.env.get(name, agentId),
      chosen,
      home: os.homedir(),
      platform: this.deps.platform,
      adapterDir: launch.kind === 'package' ? (inUse ?? fallbackDir) : null,
      ...dshDetailsContext(slot, this.deps.env.agentEnv(agentId), chosen, currentLocale()),
      log: (level, message) => this.deps.diagnostics.log(level, message),
    })
  }

  mcpDiscoveryAgents(): { id: AgentId; harness: HarnessId; folder: string | null }[] {
    return [...this.slots.values()]
      .filter((slot) => this.has(slot.id))
      .map((slot) => ({
        id: slot.id,
        harness: slot.def.id,
        folder: this.chosenFolder(slot),
      }))
  }

  /** The places, one per agent with an `mcpConfig`, where each keeps MCP servers of its own. */
  async mcpPlaces(): Promise<McpStatus['places']> {
    const { platform } = this.deps
    const places: McpStatus['places'] = []
    for (const slot of this.slots.values()) {
      const config = slot.def.mcpConfig
      if (!config) continue
      const location = await mcpLocation(
        slot.def.id,
        (name) => this.deps.env.get(name, slot.id),
        os.homedir(),
        platform,
        this.chosenFolder(slot),
        (level, message) => this.deps.diagnostics.log(level, message),
      )
      if (!location) continue
      places.push({
        agentId: slot.id,
        path: location.path,
        exists: location.exists,
        env: location.env,
        chosen: location.chosen,
        project: config.project,
        listCommand: config.listCommand ?? null,
      })
    }
    return places
  }

  /** What the agents reported in an earlier run, shown until each reports again. */
  restore(file: AgentsFile): void {
    let pruned = false
    for (const [agentId, entry] of Object.entries(file.agents) as [
      AgentId,
      AgentsFile['agents'][AgentId],
    ][]) {
      const slot = this.slots.get(agentId)
      if (!slot || !entry) continue
      slot.account = entry.account
      slot.claudeTokenIdentityAuthoritative = false
      slot.claudeAuthStatusOAuthToken = false
      // Drop persisted limits for harnesses that do not read plan limits, agents whose official
      // source is disabled, and any window an earlier run kept under one of Claude Code's other
      // names.
      const officialDisabled = this.isOfficialDisabled(agentId)
      const keptRaw =
        !officialDisabled && this.usageLimits.hasLimits(agentId)
          ? entry.limits.filter((limit) => planWindow(limit.window) === limit.window)
          : []
      const kept =
        slot.def.id === 'codex'
          ? pruneStaleCodexSpendLimits(keptRaw)
          : slot.def.id === 'antigravity'
            ? pruneFabricatedAntigravityLimits(keptRaw)
            : keptRaw
      if (kept.length !== entry.limits.length) pruned = true
      slot.limits = new Map(kept.map((limit) => [limit.window, limit]))
      if (slot.def.id === 'antigravity' && kept.length > 0) {
        // Carry over the latest persisted reading timestamp so app restarts honor the cooldown.
        slot.limitsReadAt = Math.max(0, ...kept.map((limit) => limit.observedAt))
      }
      const keptBalances =
        !officialDisabled && this.usageLimits.hasLimits(agentId) ? (entry.balances ?? []) : []
      if (keptBalances.length !== (entry.balances?.length ?? 0)) pruned = true
      slot.balances = keptBalances
      this.resetCodexCreditsTracking(slot)
      slot.initRecord = entry.init ?? null
      slot.apiKey = entry.apiKey === true
      slot.answeredSignIn = entry.signIn ?? null
      if (this.usageLimits.sharesAntigravitySignIn(slot)) {
        slot.agyAcceptedEmail = entry.acceptedEmail ?? entry.account?.email ?? null
      }
      restoreLimitsOwner(slot, entry.limitsOwner)
      if (slot.limits.size !== kept.length) pruned = true
      slot.remembered = rememberedJson(slot, officialDisabled)
      if (slot.def.id === 'antigravity') this.usageLimits.decideSignIn(slot)
      this.emit(slot)
    }
    if (pruned) this.remember()
  }

  /**
   * Brings an agent's account and plan limits up to date for Settings › Agents, starting an agent
   * that reports them. Never installs: an agent that would need an install first is left alone.
   */
  async refreshAccount(
    agentId: AgentId,
    options?: { force?: boolean; afterSignIn?: boolean },
  ): Promise<void> {
    const slot = this.registeredSlot(agentId)
    if (this.isDisabled(agentId)) return
    const before = accountSnapshot(slot)
    const afterSignIn = options?.afterSignIn === true
    let failed: unknown
    let hasError = false
    try {
      await trackAccountRefresh(
        slot,
        this.runRefreshAccount(slot, options?.force === true, afterSignIn),
      )
    } catch (error) {
      failed = error
      hasError = true
    }
    if (afterSignIn) {
      this.usageLimits.acceptSharedAccount(slot)
      this.emit(slot)
    }
    if (afterSignIn || accountIdentityChanged(before, accountSnapshot(slot))) {
      await this.hooks.accountChanged(slot.id)
    }
    if (hasError) throw failed
  }

  private async runRefreshAccount(slot: Slot, force: boolean, afterSignIn: boolean): Promise<void> {
    const agentId = slot.id
    if (slot.def.id === 'opencode') return this.refreshProviders(slot, force)
    if (slot.def.id === 'deepseek') {
      // Check dsh's credential file and balance first so rotated keys recycle the idle process
      // once and verify directly; only probe a hidden session if a custom route may exist.
      await this.refreshBalance(slot, force)
      if (force && slot.signIn === 'required') await this.checkSignIn(slot)
      return
    }
    if (slot.def.id === 'glm') {
      await this.detectAll()
      await this.readGlmSignIn(slot, { afterSignIn })
      return
    }
    if (slot.def.id === 'zcode') {
      await this.detectAll()
      await this.readZCodeSignIn(slot, { afterSignIn })
      if (slot.signIn !== 'required' && (await this.configWatch.hasStaleConfigOptions(agentId))) {
        void this.readOptions(agentId)
      }
      return
    }
    if (slot.def.id === 'cursor' && (force || afterSignIn)) forgetKeychainRefusal()
    const wasRequired = slot.signIn === 'required'
    const hadAuthStatus = slot.runtime?.init.capabilities.authStatus === true
    let codexSync: CodexLocalSyncResult | null = null
    if (afterSignIn && shouldRestartIdleSlotAfterSignIn(slot, this.hooks.liveSessions(slot.id))) {
      await this.stopProcess(slot)
    } else if (
      force &&
      slot.def.id === 'gemini' &&
      slot.runtime &&
      liveSessionCount(slot, this.hooks) === 0
    ) {
      await this.stopProcess(slot)
    } else if (slot.def.id === 'codex') {
      codexSync = await syncCodexBeforeAccountRefresh(this.codexAuthSyncHost(), slot, afterSignIn)
    } else if (slot.def.id === 'droid') {
      await this.usageLimits.droid.syncLocalConfig(slot, { stopIdleOnChange: force })
    }
    let authStatusRead = false
    const skipStaleCodexAuthStatus =
      slot.def.id === 'codex' && (slot.codexRestartPending || runsOnOldAccount(slot))
    if (
      !skipStaleCodexAuthStatus &&
      slot.runtime &&
      !slot.runtime.connection.isClosed &&
      slot.runtime.init.capabilities.authStatus &&
      slot.runtime.connection.readAuthStatus
    ) {
      try {
        await withOperationTimeout(
          slot.runtime.connection.readAuthStatus(force ? { force: true } : undefined),
          this.timings.accountReadMs,
          `auth/status timed out after ${this.timings.accountReadMs}ms`,
        )
        if (!slot.runtime.connection.isClosed) authStatusRead = true
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: auth/status failed: ${(error as Error).message}`,
        )
      }
    }
    if (!slot.def.reportsAccount) {
      if (slot.def.id === 'antigravity') {
        const sync = await this.usageLimits.syncAntigravityIdentity(slot)
        let planProbed = false
        if (sync.accountSwitched || slot.agyPlanNeedsRefresh) {
          await this.usageLimits.releaseAfterAntigravitySwitch(slot)
          await this.usageLimits.probeAntigravityPlan(slot, { allowShrink: sync.accountSwitched })
          planProbed = true
        }
        if (force && wasRequired && slot.signIn === 'required') {
          await this.checkSignIn(slot)
          await this.usageLimits.syncAntigravityIdentity(slot)
          planProbed = true
        }
        const ownHome = this.ownHome(slot)
        const canReadLimits =
          this.usageLimits.hasLimits(agentId) &&
          (afterSignIn || slot.signIn !== 'required') &&
          (ownHome ? slot.agyTokenPresent : antigravityLimitsRead(slot.signInMethod) === 'read')
        if (canReadLimits) {
          if (afterSignIn) slot.limitsReadAt = 0
          const shouldProbe = (force || afterSignIn) && !planProbed
          let limitsFailed = false
          let limitsTransientNetworkFailure = false
          await this.usageLimits
            .refreshLimits(agentId, {
              force: force || afterSignIn,
              probePlan: shouldProbe,
            })
            .catch((error: unknown) => {
              limitsFailed = true
              const message = agentError(error).message
              const rawMessage = error instanceof Error ? error.message : ''
              limitsTransientNetworkFailure =
                isAgyTransientNetworkError(message) ||
                (rawMessage !== '' && isAgyTransientNetworkError(rawMessage))
              this.deps.diagnostics.log(
                'warn',
                `${slot.name}: the plan limits read failed: ${message}`,
              )
            })
          // If `/usage` failed before `readAntigravityLimits` could probe the plan tier, still
          // refresh the plan badge and model catalog on an explicit forced account refresh, unless
          // the failure was a transient network error where probing would hit the same outage window.
          if (
            limitsFailed &&
            !limitsTransientNetworkFailure &&
            shouldProbe &&
            slot.signIn !== 'required'
          ) {
            await this.usageLimits.probeAntigravityPlan(slot, {
              restartIdle: true,
              allowShrink: afterSignIn || sync.accountSwitched,
            })
          }
        } else if (
          (force || afterSignIn) &&
          !planProbed &&
          slot.signIn !== 'required' &&
          antigravityLimitsRead(slot.signInMethod) !== 'none'
        ) {
          await this.usageLimits.probeAntigravityPlan(slot, {
            restartIdle: true,
            allowShrink: afterSignIn || sync.accountSwitched,
          })
        }
        if (
          (force || afterSignIn) &&
          slot.runtime?.init.capabilities.authStatus &&
          slot.signIn !== 'required' &&
          this.usageLimits.isAntigravityCatalogStaleForLimits(slot)
        ) {
          this.scheduleOptionsRefresh(slot)
        }
        return
      }
      if (slot.def.id === 'pi') {
        if (force && wasRequired && slot.signIn === 'required') await this.checkSignIn(slot)
        else if (afterSignIn || force || slot.modelProviders === null) {
          await this.readModelProviders(slot)
        }
        return
      }
      let signInVerified = authStatusRead
      if (afterSignIn && hadAuthStatus && !slot.runtime) {
        await this.detectAll()
        if (slot.h.detection?.state === 'available' && slot.h.detection.spec) {
          const restarted = await this.ensureReady(agentId).catch(() => null)
          if (restarted?.init.capabilities.authStatus) signInVerified = true
        }
      }
      if (force && wasRequired && slot.signIn === 'required') {
        if ((await this.checkSignIn(slot)) === 'verified') signInVerified = true
      }
      // A stored sign-in that was missing or expired may have been renewed externally, which only reading it again shows.
      const readAgain =
        afterSignIn || (force && (slot.storedSignInMissing || slot.credentialExpired))
      if (this.usageLimits.hasLimits(agentId) && (readAgain || slot.signIn !== 'required')) {
        if (afterSignIn) slot.limitsReadAt = 0
        await this.usageLimits
          .refreshLimits(agentId, { force: force || afterSignIn })
          .catch((error: unknown) => {
            this.deps.diagnostics.log(
              'warn',
              `${slot.name}: the plan limits read failed: ${agentError(error).message}`,
            )
          })
      }
      if (afterSignIn && wasRequired && slot.signIn === 'required' && !signInVerified) {
        if (clearUnverifiableSignInRequired(slot)) this.emit(slot)
      }
      if (afterSignIn || (slot.def.id === 'devin' && force)) {
        this.configWatch.forgetOptionsFailures(slot)
      }
      if (
        optionsFreshnessOf(slot.def).refreshAfterAccountCheck &&
        slot.signIn !== 'required' &&
        (await this.configWatch.hasStaleConfigOptions(agentId))
      ) {
        void this.readOptions(agentId)
      }
      return
    }
    await this.detectAll()
    if (slot.def.id === 'codex') {
      const sync =
        codexSync ??
        (await this.syncCodexLocalAccount(slot, {
          reconcileRuntime: true,
          ignoreHidden: true,
          skipAutoLimitsRefresh: true,
        }))
      if (sync.gateway) {
        this.usageLimits.limitsReadEnded(slot, null)
        return
      }
      if ((slot.codexRestartPending || runsOnOldAccount(slot)) && slot.runtime) {
        return
      }
    }
    if (slot.def.id === 'claude-code') {
      const synced = await this.syncClaudeConfiguredAccount(slot, {
        liftExpired: true,
        clearWhenRemoved: force || afterSignIn,
        reconcileRuntime: true,
      })
      if (synced.configured) {
        this.usageLimits.limitsReadEnded(slot, null)
        return
      }
      const wasNonSubscription = slot.account !== null && slot.account.kind !== 'account'
      const probeAuth =
        force ||
        synced.cleared ||
        slot.account === null ||
        wasNonSubscription ||
        slot.signIn === 'required'
      const beforeReadAt = slot.claudeAuthStatusReadAt
      const epochBefore = slot.accountEpoch
      const probe = this.readClaudeAuthStatus(slot, { force: probeAuth, reportSignedOut: true })
      // 先等待轻量 CLI 状态解析完成：若是已确认未登录或第三方自定义网关（如仅配置 ANTHROPIC_BASE_URL），
      // 无需再启动 SDK 子进程查询不存在的套餐配额；若 CLI 探测失败且为 force，仍允许走后续回退。
      await probe
      const authProbed = slot.claudeAuthStatusReadAt > beforeReadAt
      if (slot.accountEpoch !== epochBefore) {
        await this.hooks.accountChanged(slot.id)
      }
      if (claudeWithoutSubscription(slot)) {
        this.usageLimits.limitsReadEnded(slot, null)
        return
      }
      try {
        if ((!force || authProbed) && slot.signIn === 'required') return
        if (!slot.runtime && (slot.h.detection?.state !== 'available' || !slot.h.detection.spec))
          return
        if (afterSignIn || (wasRequired && slot.signIn === 'signed-in')) slot.limitsReadAt = 0
        if (this.usageLimits.hasLimits(agentId)) {
          await this.usageLimits.refreshLimits(agentId, { force: force || afterSignIn })
        } else {
          await this.ensureReady(agentId)
        }
      } catch (error) {
        // Still signed out: the notice stays, and opening the page is not an error.
        if (force && error instanceof HostError && error.code === 'auth_required') return
        throw error
      }
      return
    }
    try {
      const canStart =
        !!slot.runtime || (slot.h.detection?.state === 'available' && !!slot.h.detection.spec)
      if (
        (!slot.runtime || slot.runtime.connection.isClosed) &&
        !authStatusRead &&
        canStart &&
        (((afterSignIn || codexSync?.runtimeRestarted) && hadAuthStatus) ||
          (slot.def.id === 'cline' && (force || afterSignIn || slot.account === null)))
      ) {
        const started = await this.ensureReady(agentId)
        if (started.init.capabilities.authStatus) authStatusRead = true
      }
      if ((!force || authStatusRead) && slot.signIn === 'required') {
        if (slot.limits.size > 0 || slot.limitsError !== null) {
          slot.limits.clear()
          this.usageLimits.clearLimitsError(slot)
          this.emit(slot)
        }
        return
      }
      if (
        codexWithoutChatGptAuth(slot) ||
        (slot.def.id === 'cline' && slot.account?.kind === 'api_key')
      ) {
        if (slot.def.id === 'codex') slot.limitsUnsupported = true
        if (slot.limits.size > 0 || slot.balances.length > 0 || slot.limitsError !== null) {
          slot.limits.clear()
          slot.balances = []
          this.usageLimits.clearLimitsError(slot)
          this.emit(slot)
        }
        return
      }
      if (!canStart) return
      if (afterSignIn || (wasRequired && slot.signIn === 'signed-in')) slot.limitsReadAt = 0
      const beforeLimitsReadAt = slot.limitsReadAt
      if (slot.def.id === 'codebuddy') {
        await refreshCodebuddyAccount(this.codebuddySyncHost(), slot, { force, afterSignIn })
      } else if (this.usageLimits.hasLimits(agentId)) {
        const forceLimits = force || afterSignIn
        await this.usageLimits.refreshLimits(agentId, {
          force: forceLimits,
          ...(slot.def.id === 'codex' ? { probePlan: forceLimits && !authStatusRead } : {}),
        })
        if (
          afterSignIn &&
          wasRequired &&
          slot.signIn === 'required' &&
          !authStatusRead &&
          slot.limitsReadAt === beforeLimitsReadAt
        ) {
          // CLI 版本低于用量读取门槛等原因未执行实际探测时，避免卡死在需登录状态。
          if (clearUnverifiableSignInRequired(slot)) this.emit(slot)
        }
      } else {
        await this.ensureReady(agentId)
      }
    } catch (error) {
      // Still signed out: the notice stays, and opening the page is not an error.
      if (force && error instanceof HostError && error.code === 'auth_required') return
      throw error
    }
  }

  /**
   * Pi names no account, only the providers its models come from, which it lists when a session
   * starts: before any did, a hidden session reads them, once for all who ask meanwhile.
   */
  private async readModelProviders(slot: Slot): Promise<void> {
    await this.detectAll()
    if (!slot.runtime && (slot.h.detection?.state !== 'available' || !slot.h.detection.spec)) return
    if (slot.providersRun) return slot.providersRun
    slot.providersRun = this.readFirstOptions(slot.id).finally(() => {
      slot.providersRun = null
    })
    return slot.providersRun
  }

  /**
   * Asks a signed-out agent that reports no account whether it still is, in a hidden session: a
   * sign-in made in its terminal or files, such as Pi's providers, tells Kettu nothing otherwise.
   */
  private async checkSignIn(slot: Slot): Promise<'verified' | 'unsupported'> {
    await this.detectAll()
    if (!slot.runtime && (slot.h.detection?.state !== 'available' || !slot.h.detection.spec)) {
      return 'unsupported'
    }
    await slot.optionsRun?.catch(() => {})
    await slot.firstOptionsRun?.catch(() => {})
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    // Recycle an idle process holding expired credentials so the probe reads renewed auth files.
    if (slot.credentialExpired && slot.runtime && liveSessionCount(slot, this.hooks) === 0) {
      await this.stopProcess(slot)
    }
    try {
      const runtime = await this.ensureReady(slot.id)
      if (!runtime.connection.unpromptedSessions) return 'unsupported'
      await this.readInHiddenSession(slot, runtime, log, undefined)
    } catch (error) {
      // Still signed out: the notice stays, and opening the page is not an error.
      if (error instanceof AgentRequestError && error.kind === 'auth_required') return 'verified'
      if (error instanceof HostError && error.code === 'auth_required') return 'verified'
      throw agentError(error)
    }
    if (slot.credentialExpired && !this.usageLimits.hasLimits(slot.id)) {
      this.signedIn(slot.id, { verified: true })
    }
    if (slot.signIn === 'signed-in') {
      await this.hooks.accountChanged(slot.id)
      this.hooks.signedIn(slot.id)
    }
    return 'verified'
  }

  /**
   * What reads an OpenCode agent's stored sessions; null for another agent. The server that runs
   * its sessions reads them while it runs, else OpenCode's own client does.
   */
  openCode(agentId: AgentId): OpenCodeSessions | null {
    const slot = this.slots.get(agentId)
    if (!slot || harnessOf(agentId) !== 'opencode') return null
    const connection = slot.stopping ? null : slot.runtime?.connection
    return connection instanceof OpenCodeFolders && !connection.isClosed
      ? connection.stored
      : this.openCodeClient(slot)
  }

  private openCodeClient(slot: Slot): OpenCodeClient {
    const version = this.programVersion(slot.h)
    const rule = this.programRule(slot.h)
    const protocol = preferredProtocol(slot.def, version, rule, slot.preferredFailed)
    return openCodeClientFor(
      slot,
      {
        program: this.display(slot).command,
        env: this.deps.env.agentEnv(slot.id),
        platform: this.deps.platform,
        fetch: this.network.fetchFor(slot.id),
        runProgram: this.deps.runProgram,
        signal: this.accountAbort.signal,
      },
      protocol === 'opencode-server' ? this.hostedHooks(slot, true) : null,
    )
  }

  private async refreshProviders(slot: Slot, force: boolean): Promise<void> {
    const inTurn = this.usageLimits.turnFor(slot, force)
    // An update may finish while detection or the config check is still pending.
    const { platform } = this.deps
    const signal = openCodeAccountSignal(slot, platform)
    const cancelled = () =>
      this.stopped || signal.aborted || openCodeAccountsBlocked(slot, platform)
    if (cancelled()) return
    await this.detectAll()
    if (!slot.runtime) await slot.h.binaryVersionAsked
    if (cancelled() || slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return
    if (slot.providersRun) return slot.providersRun
    const due = () => !cancelled() && (force || Date.now() >= slot.providersNextReadAt)
    if (due()) {
      await inTurn(async () => {
        if (due()) {
          slot.providersRun ??= this.usageLimits
            .limitedRead(slot, this.readProviders(slot, force))
            .finally(() => {
              slot.providersRun = null
            })
        }
        await slot.providersRun
      })
    }
    if (cancelled() || !(await this.configWatch.hasStaleConfigOptions(slot.id))) return
    if (!cancelled()) await this.readOptions(slot.id)
  }

  private codebuddySyncHost(): CodebuddySyncHost {
    return {
      platform: this.deps.platform,
      homeDir: this.deps.homeDir,
      accountReadMs: this.timings.accountReadMs,
      hooks: () => this.hooks,
      agentEnv: (id) => this.deps.env.agentEnv(id),
      ensureReady: (id) => this.ensureReady(id),
      stopProcess: (s) => this.stopProcess(s),
      readCodebuddySignIn: (s, conn) => this.usageLimits.readCodebuddySignIn(s, conn),
      hasLimits: (id) => this.usageLimits.hasLimits(id),
      refreshLimits: (id, opts) => this.usageLimits.refreshLimits(id, opts),
      clearLimitsError: (s) => this.usageLimits.clearLimitsError(s),
      resetLimitsBackoff: (s) => this.usageLimits.resetLimitsBackoff(s),
      signedOut: (s, opts) => this.usageLimits.signedOut(s, opts),
      hasStaleConfigOptions: (id) => this.configWatch.hasStaleConfigOptions(id),
      scheduleOptionsRefresh: (s) => this.scheduleOptionsRefresh(s),
      logWarn: (message) => this.deps.diagnostics.log('warn', message),
      emit: (s) => this.emit(s),
    }
  }

  private syncCodebuddyLocalCredentials(slot: Slot): Promise<CodebuddyLocalSyncResult> {
    return syncCodebuddyLocalCredentialsHelper(this.codebuddySyncHost(), slot)
  }

  private async readProviders(slot: Slot, force = false): Promise<void> {
    const before = accountSnapshot(slot)
    const beforeConnectedKey = openCodeConnectedAccountsKey(slot.providers)
    let client: OpenCodeClient | undefined
    try {
      const display = this.display(slot)
      const coldStart = slot.providersReadAt === 0
      client = this.openCodeClient(slot)
      const current = await client.providers()
      if (client.cancelled) return
      const providers = current.map((provider) => mergeOpenCodeProvider(slot, provider, coldStart))
      const officialDisabled = this.isOfficialDisabled(slot.id)
      slot.providers = providers.map((provider) => ({
        ...provider,
        ...(officialDisabled ? { usage: null } : {}),
        loginCommand: formatCommand(
          {
            command: display.command,
            args: ['auth', 'login', provider.id],
            env: display.env,
          },
          this.deps.platform,
          this.terminalShellKind(),
        ),
      }))
      slot.providersError = null
      const now = Date.now()
      slot.providersReadAt = now
      const hasUsageError =
        !officialDisabled && providers.some((provider) => provider.usage?.state === 'error')
      slot.providersNextReadAt = hasUsageError ? 0 : now + this.timings.limitsMs
      slot.limits.clear()
      if (!officialDisabled) {
        for (const provider of providers) {
          for (const limit of provider.usage?.limits ?? []) {
            const window = `${provider.id}:${limit.window}`
            slot.limits.set(window, {
              ...limit,
              window,
              label: `${provider.name} · ${limit.label}`,
            })
          }
        }
      }
      const connected = providers
        .filter((provider) => provider.accounts.some((a) => !a.needsAuth))
        .sort((a, b) => a.id.localeCompare(b.id))
      slot.account =
        connected.length > 0
          ? { kind: 'external', label: connected.map((p) => p.name).join(', '), email: null }
          : null
      const wasRequired = slot.signIn === 'required'
      // Free and local models work without a connected account.
      slot.signIn = connected.length > 0 ? 'signed-in' : 'unknown'
      const identityChanged = accountIdentityChanged(before, accountSnapshot(slot))
      const accountsChanged =
        !coldStart && openCodeConnectedAccountsKey(slot.providers) !== beforeConnectedKey
      if (connected.length > 0 && (force || identityChanged || accountsChanged)) {
        slot.credentialExpired = false
      }
      if (identityChanged || accountsChanged) {
        slot.openCodeOptionsDirty = true
        await this.hooks.accountChanged(slot.id)
        if (slot.runtime) await this.stopOrDeferOpenCode(slot)
      }
      if (wasRequired && connected.length > 0) this.hooks.signedIn(slot.id)
    } catch {
      if (client?.cancelled) return
      slot.providersError = t('agent.providersFailed')
      throw new HostError('agent_unavailable', slot.providersError)
    } finally {
      this.emit(slot)
    }
  }

  private async refreshBalance(slot: Slot, force: boolean): Promise<void> {
    if (slot.balanceRun) return slot.balanceRun
    if (!force && Date.now() - slot.balanceReadAt < this.timings.limitsMs) return
    slot.balanceRun = this.usageLimits.limitedRead(slot, this.readBalance(slot)).finally(() => {
      slot.balanceRun = null
    })
    return slot.balanceRun
  }

  /**
   * Asks DeepSeek for the balance of the sign-in the agent's dsh home holds: an API key's at its
   * API, an account's at its platform. The credential is read for this one request and never kept.
   * The route is read again here too, since dsh tells Kettu nothing when the user signs in in its
   * own page or a terminal.
   */
  private async readBalance(slot: Slot): Promise<void> {
    if (this.isOfficialDisabled(slot.id)) return
    await this.detectAll()
    if (this.isOfficialDisabled(slot.id)) return
    const env = { ...this.deps.env.agentEnv(slot.id), DSH_HOME: this.dshFolder(slot) }
    const [route, credHash] = await Promise.all([readDshProvider(env), hashDshCredentials(env)])
    const prevHash = slot.dshCredentialHash
    slot.dshCredentialHash = credHash
    const credsChanged = prevHash !== null && prevHash !== credHash
    if (credsChanged) {
      if (route) slot.credentialExpired = false
      await this.hooks.accountChanged(slot.id)
      if (slot.runtime && liveSessionCount(slot, this.hooks) === 0) {
        await this.stopProcess(slot)
      }
    }
    if (route) {
      if (slot.account?.kind !== routeAccount(route).kind || slot.signIn !== 'signed-in') {
        this.setAccount(slot, routeAccount(route))
      }
    } else if (
      (credsChanged || prevHash === null) &&
      (slot.account?.kind === 'account' || slot.account?.kind === 'api_key')
    ) {
      // DeepSeek official/account credentials were removed; clear stale account and balance while
      // leaving `unknown` so any custom route in dsh's model list can still run.
      slot.account = null
      slot.balance = null
      slot.balanceRoute = null
      if (slot.signIn === 'signed-in') slot.signIn = 'unknown'
    }
    const now = Date.now()
    const agentNet = this.network.fetchFor(slot.id)
    let read: AccountBalance | null = null
    if (route === 'deepseek-official') {
      const key = await readDshKey(env)
      if (key) {
        read = {
          usage: await readProviderUsage({ providerId: 'deepseek', key, now, fetch: agentNet }),
          expired: false,
        }
      }
    } else if (route === 'deepseek-account') {
      const token = await readDshAccountToken(env)
      if (token) read = await readAccountBalance({ token, now, fetch: agentNet })
    }
    if (this.isOfficialDisabled(slot.id)) return
    if (read?.usage.state === 'ready' && route) {
      slot.credentialExpired = false
      if (slot.account?.kind !== routeAccount(route).kind || slot.signIn !== 'signed-in') {
        this.setAccount(slot, routeAccount(route))
      }
    }
    const previous = slot.balanceRoute === route ? slot.balance : null
    // A failed read keeps the last balance of the same route, marked as old by its time; an
    // expired sign-in keeps none, since only signing in again shows it.
    slot.balance =
      read?.usage.state === 'error' && !read.expired && previous && previous.balances.length > 0
        ? { ...read.usage, balances: previous.balances, observedAt: previous.observedAt }
        : (read?.usage ?? null)
    slot.balanceRoute = route
    slot.balanceReadAt = now
    this.emit(slot)
  }

  async providerAction(input: AgentProviderAction): Promise<void> {
    const slot = this.registeredSlot(input.agentId)
    if (slot.def.id !== 'opencode') throw invalidParams(t('agent.noProviders'))
    if (slot.providerActionRun) throw new HostError('busy', t('agent.providerBusy'))
    const run = async (): Promise<void> => {
      await this.detectAll()
      if (!slot.runtime) await slot.h.binaryVersionAsked
      const detection = slot.h.detection
      if (detection?.state !== 'available' || !detection.spec) {
        throw new HostError(
          'agent_unavailable',
          detection && detection.state !== 'available'
            ? detection.detail
            : t('agent.notAvailable', { agent: slot.def.name }),
        )
      }
      await slot.providersRun
      await this.openCodeClient(slot).action(input)
      slot.openCodeOptionsDirty = true
      await this.credentialsChanged(slot)
      await this.refreshProviders(slot, true)
    }
    slot.providerActionRun = run().finally(() => {
      slot.providerActionRun = null
    })
    return slot.providerActionRun
  }

  /** Synchronous check for whether `agentId` is currently behind a known-unreachable proxy. */
  isProxyUnreachable(agentId: AgentId): boolean {
    return this.deps.proxyHealth?.isKnownUnreachableFor(agentId) === true
  }

  /**
   * Triggers a coalesced lightweight proxy TCP probe when a transient/proxy network error is
   * observed so unreachable proxy notices surface promptly even on non-auth failures.
   */
  noteNetworkError(agentId: AgentId, error: unknown): void {
    const monitor = this.deps.proxyHealth
    if (!monitor || !monitor.mightHaveActiveProxy(agentId)) return
    if (!isTransientOrProxyNetworkError(error)) return
    void monitor.checkForAgent(agentId).catch(() => {})
  }

  /**
   * Async proxy/transient disconnect guard: returns true when `error` is a transient/proxy
   * network error or a lightweight TCP probe confirms the agent's active proxy is unreachable.
   */
  async checkProxyUnreachable(agentId: AgentId, error?: unknown): Promise<boolean> {
    const monitor = this.deps.proxyHealth
    if (error !== undefined && isTransientOrProxyNetworkError(error)) {
      if (monitor?.mightHaveActiveProxy(agentId)) {
        await monitor.checkForAgent(agentId).catch(() => {})
      }
      return true
    }
    if (!monitor) return false
    if (monitor.isKnownUnreachableFor(agentId)) return true
    if (!monitor.mightHaveActiveProxy(agentId)) return false
    const check = await monitor.checkForAgent(agentId).catch(() => null)
    return check?.unreachable === true
  }

  /**
   * Guards non-explicit transitions into `signIn = 'required'` against transient/proxy failures.
   * Runs synchronously when no proxy is configured; probes via TCP before flipping otherwise.
   */
  private guardAuthFlip(
    slot: Slot,
    apply: () => void,
    options?: { error?: unknown; localOnly?: boolean },
  ): void {
    if (options?.localOnly) {
      slot.proxyAuthGuardSeq++
      apply()
      return
    }
    if (options?.error !== undefined && isTransientOrProxyNetworkError(options.error)) {
      slot.proxySuppressedAuth = true
      this.noteNetworkError(slot.id, options.error)
      return
    }
    const monitor = this.deps.proxyHealth
    if (monitor?.isKnownUnreachableFor(slot.id)) {
      slot.proxySuppressedAuth = true
      return
    }
    if (monitor?.mightHaveActiveProxy(slot.id)) {
      const seq = ++slot.proxyAuthGuardSeq
      void monitor.checkForAgent(slot.id).then(
        (check) => {
          if (this.stopped || slot.proxyAuthGuardSeq !== seq) return
          if (check.unreachable) {
            slot.proxySuppressedAuth = true
            return
          }
          apply()
        },
        () => {
          if (this.stopped || slot.proxyAuthGuardSeq !== seq) return
          apply()
        },
      )
      return
    }
    slot.proxyAuthGuardSeq++
    apply()
  }

  /**
   * Silently refreshes affected running or previously erroring agents after a proxy outage
   * recovers so limits and auth states converge without starting unused agents.
   */
  onProxyRecovered(info: { scope: 'global' | 'agent'; affectedAgents: AgentId[] }): void {
    if (this.stopped) return
    const settings = this.deps.settings()
    const recoveredAgents = new Set(info.affectedAgents)
    const syntheticOutage = {
      state: 'unreachable' as const,
      proxyUrl: null,
      source: null,
      scope: info.scope,
      affectedAgents: info.affectedAgents,
      errorCode: null,
      checkedAt: Date.now(),
    }
    for (const slot of this.slots.values()) {
      if (!this.has(slot.id) || this.isDisabled(slot.id)) continue
      if (this.isOfficialDisabled(slot.id)) continue
      if (this.isProxyUnreachable(slot.id)) continue
      const agentProxyMode = settings.agentProxies?.[slot.id]?.mode ?? 'follow'
      const affected =
        recoveredAgents.has(slot.id) ||
        isAgentAffectedByProxyOutage(slot.id, syntheticOutage, settings) ||
        (info.scope === 'global' && agentProxyMode === 'follow' && settings.proxy.mode === 'off')
      if (!affected) continue
      const shouldRefresh =
        slot.proxySuppressedAuth ||
        slot.limitsError !== null ||
        slot.runtime !== null ||
        slot.limits.size > 0
      slot.proxySuppressedAuth = false
      if (!shouldRefresh) continue
      this.usageLimits.resetLimitsBackoff(slot)
      if (
        slot.runtime &&
        !slot.runtime.connection.isClosed &&
        slot.runtime.init.capabilities.authStatus &&
        slot.runtime.connection.readAuthStatus
      ) {
        void slot.runtime.connection.readAuthStatus().catch(() => {})
      } else if (slot.def.id === 'claude-code') {
        void this.readClaudeAuthStatus(slot, { force: true, reportSignedOut: false })
      }
      if (this.usageLimits.hasLimits(slot.id) && slot.signIn !== 'required') {
        void this.usageLimits.refreshLimits(slot.id, { skipCooldown: true }).catch(() => {})
      }
    }
  }

  authRequired(agentId: AgentId, options?: { credentialExpired?: boolean; error?: unknown }): void {
    const slot = this.slots.get(agentId)
    if (!slot || slot.signInCheck) return
    this.guardAuthFlip(
      slot,
      () => {
        const expired =
          options?.credentialExpired === true ||
          slot.signIn === 'signed-in' ||
          (slot.account !== null && slot.account.kind !== 'none')
        if (this.checksSavedSignIn(slot)) {
          slot.signInCheck = this.checkSavedSignIn(slot, expired).finally(() => {
            slot.signInCheck = null
          })
          return
        }
        const nextExpired = slot.credentialExpired || expired
        if (slot.signIn === 'required' && slot.credentialExpired === nextExpired) return
        slot.signIn = 'required'
        slot.credentialExpired = nextExpired
        if (slot.def.id === 'pi') slot.modelProviders = null
        this.usageLimits.clearAntigravityLimitsDeferred(slot)
        this.emit(slot)
      },
      { error: options?.error },
    )
  }

  /**
   * Whether a refused sign-in is first checked against the Google sign-in agy holds: once per
   * process of the default Antigravity agent, whose sign-in is the user's terminal `agy`'s.
   */
  private checksSavedSignIn(slot: Slot): boolean {
    return (
      slot.def.id === 'antigravity' &&
      !!slot.def.configFlag &&
      !this.ownHome(slot) &&
      !!slot.runtime &&
      slot.launched !== null &&
      slot.signInChecked !== slot.launched
    )
  }

  /**
   * agy refused a session though it may still hold a Google sign-in: its ACP mode keeps to the
   * method its last ACP client chose, such as an API key that is gone since. When a scratch agy
   * shows that sign-in, the running one is signed in with it, which opens no browser; otherwise
   * the agent must sign in.
   */
  private async checkSavedSignIn(slot: Slot, expired = false): Promise<void> {
    const { runtime, launched } = slot
    slot.signInChecked = launched
    const log = (level: 'info' | 'warn', message: string): void =>
      this.deps.diagnostics.log(level, `${slot.name}: ${message}`)
    try {
      const method = await savedGoogleSignIn({
        parent: this.deps.reportsDir,
        launch: (folder) => this.launchSignInCheck(slot, folder),
      })
      // A process started since is checked on its own refusal.
      if (!runtime || slot.runtime !== runtime) return
      if (method) {
        const abort = new AbortController()
        const timer = setTimeout(() => abort.abort(), SIGN_IN_CHECK_MS)
        try {
          // A page to open means a new sign-in, which is the user's to start.
          await runtime.connection.authenticate(method, {
            openLink: () => abort.abort(),
            signal: abort.signal,
          })
        } finally {
          clearTimeout(timer)
        }
        log('info', `signed in again with the Google sign-in agy holds (${method})`)
        slot.signIn = 'signed-in'
        slot.credentialExpired = false
        slot.accountRefused = false
        await this.usageLimits.syncAntigravityIdentity(slot)
        this.emit(slot)
        await this.hooks.accountChanged(slot.id)
        this.hooks.signedIn(slot.id)
        if (this.usageLimits.hasLimits(slot.id)) {
          this.usageLimits.refreshLimits(slot.id, { force: true }).catch((error: unknown) => {
            log('warn', `the plan limits read failed: ${agentError(error).message}`)
          })
        }
        return
      }
      log('info', 'refused a session and holds no Google sign-in')
    } catch (error) {
      log('warn', `could not sign in again with its Google sign-in: ${agentError(error).message}`)
    }
    const nextExpired = slot.credentialExpired || expired
    if (slot.signIn === 'required' && slot.credentialExpired === nextExpired) return
    slot.signIn = 'required'
    slot.credentialExpired = nextExpired
    this.usageLimits.clearAntigravityLimitsDeferred(slot)
    this.emit(slot)
  }

  /** The user's `agy acp` as the agent runs it, with its folder in `folder` instead. */
  private launchSignInCheck(slot: Slot, folder: string): LaunchedAgent | Promise<LaunchedAgent> {
    const words = this.display(slot)
    const program = this.binaryProgram(slot)
    const flag = slot.def.configFlag!
    const paths = this.deps.platform === 'win32' ? path.win32 : path.posix
    const args = [...words.args, flag.flag, paths.join(folder, flag.under)]
    const base = this.deps.env.agentEnv(slot.id)
    const env = this.deps.launchEnv?.(slot.id, base) ?? base
    const spec: LaunchSpec = {
      command: program,
      args,
      env: words.env,
      shell: needsShell(program, this.deps.platform),
      display: { ...words, args },
    }
    const output = { stderr: () => {}, event: () => {} }
    return this.deps.launcher.launchAsync
      ? this.deps.launcher.launchAsync(slot.def, spec, env, output)
      : this.deps.launcher.launch(slot.def, spec, env, output)
  }

  /**
   * Marks the agent as signed in after a session request succeeded.
   * When `slot.credentialExpired` is set (after a 401/`auth_required`), unverified local setup
   * calls such as `session/new` or prepared sessions are ignored so they cannot falsely restore
   * `'signed-in'`; only real authentication or a verified prompt completion clears expiry.
   */
  signedIn(agentId: AgentId, options?: { verified?: boolean }): void {
    const slot = this.slots.get(agentId)
    if (!slot) return
    if (slot.credentialExpired && options?.verified !== true) return
    const staleNone = slot.account?.kind === 'none'
    if (
      slot.signIn === 'signed-in' &&
      !slot.accountRefused &&
      !staleNone &&
      !slot.credentialExpired
    ) {
      return
    }
    const wasRequired = slot.signIn === 'required'
    slot.proxyAuthGuardSeq++
    slot.proxySuppressedAuth = false
    slot.signIn = 'signed-in'
    slot.credentialExpired = false
    slot.accountRefused = false
    if (staleNone) slot.account = null
    this.emit(slot)
    if (wasRequired && options?.verified === true) this.hooks.signedIn(slot.id)
    if (slot.def.id === 'claude-code' && slot.account === null) {
      void this.syncClaudeConfiguredAccount(slot)
    }
    if (slot.def.id === 'codex' && slot.account === null) {
      void this.syncCodexLocalAccount(slot)
    }
  }

  /**
   * Runs one of the agent's own sign-in methods for the client that asked, where a page the agent
   * hands over opens. A paired device may not start one that opens a browser on this computer
   * instead, which nobody there may see. A new sign-in stops one still in progress.
   */
  async authenticate(
    agentId: AgentId,
    methodId: string,
    client: { device: boolean; openLink(url: string): void },
  ): Promise<void> {
    const runtime = await this.ensureReady(agentId)
    const method = runtime.init.authMethods.find((m) => m.id === methodId)
    if (!method) {
      throw invalidParams(
        t('agent.noSignInMethod', { agent: this.name(agentId), method: methodId }),
      )
    }
    if (method.type === 'env') {
      throw invalidParams(
        t('agent.keyInSettings', { method: method.name, agent: this.name(agentId) }),
      )
    }
    if (method.type !== 'agent') {
      throw invalidParams(t('agent.signInInTerminal', { method: method.name }))
    }
    const slot = this.slot(agentId)
    if (client.device && !handsOverPage(slot.def, methodId)) {
      throw new HostError('forbidden', t('agent.signInOnComputer', { agent: slot.name }))
    }
    slot.signInAbort?.abort()
    const abort = new AbortController()
    slot.signInAbort = abort
    const isAntigravity = slot.def.id === 'antigravity'
    const prevAgyEmail = slot.agyEmail
    const prevClearedKey = slot.agyClearedIdentityKey
    if (isAntigravity) {
      void this.usageLimits.cancelAntigravityUsage(slot)
      slot.agyStateEpoch++
      if (!this.ownHome(slot) && !slot.agyClearedIdentityKey) {
        slot.agyClearedIdentityKey = await this.usageLimits.captureAgyIdentityKey(slot)
      }
      slot.agyEmail = null
    }
    try {
      await runtime.connection.authenticate(methodId, {
        openLink: client.openLink,
        signal: abort.signal,
      })
    } catch (error) {
      if (isAntigravity) {
        slot.agyEmail = prevAgyEmail
        slot.agyClearedIdentityKey = prevClearedKey
      }
      if (abort.signal.aborted) {
        throw new HostError('agent_error', t('agent.signInCancelled', { agent: slot.name }))
      }
      throw agentError(error)
    } finally {
      if (slot.signInAbort === abort) {
        slot.signInAbort = null
        this.sessionsChanged(agentId)
      }
    }
    if (isAntigravity) {
      accountMoved(slot)
      processMoved(slot, this.hooks)
    } else slot.limitsReadAt = 0
    this.usageLimits.resetLimitsBackoff(slot)
    if (slot.account?.kind === 'none') slot.account = null
    slot.authenticatedRun = slot.launched
    slot.proxyAuthGuardSeq++
    slot.proxySuppressedAuth = false
    slot.signIn = 'signed-in'
    slot.credentialExpired = false
    slot.accountRefused = false
    this.usageLimits.droid.noteAuthenticated(slot)
    await this.usageLimits.syncAntigravityIdentity(slot)
    if (slot.def.id === 'codex') {
      await this.recordCodexRuntimeAuth(slot)
    }
    if (runtime.init.capabilities.authStatus && runtime.connection.readAuthStatus) {
      await withOperationTimeout(
        runtime.connection.readAuthStatus(),
        this.timings.accountReadMs,
        `auth/status timed out after ${this.timings.accountReadMs}ms`,
      ).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: auth/status failed: ${(error as Error).message}`,
        )
      })
    }
    if (slot.def.id === 'grok') {
      slot.grokIdentityCache = null
      await withOperationTimeout(
        this.usageLimits.readGrokSignIn(slot, runtime.connection, runtime.init, false),
        this.timings.accountReadMs,
        `sign-in read timed out after ${this.timings.accountReadMs}ms`,
      ).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: its sign-in read failed: ${(error as Error).message}`,
        )
      })
    }
    this.usageLimits.acceptSharedAccount(slot)
    if (slot.def.id === 'codebuddy' && !signsInWithKeyOnly(agentId)) {
      await withOperationTimeout(
        this.usageLimits.readCodebuddySignIn(slot, runtime.connection),
        this.timings.accountReadMs,
        `user info read timed out after ${this.timings.accountReadMs}ms`,
      ).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: its user info read failed: ${(error as Error).message}`,
        )
      })
    }
    this.emit(slot)
    await this.hooks.accountChanged(agentId)
    this.hooks.signedIn(agentId)
    // 浏览器或委托 OAuth 完成后在后台补刷一次套餐限额，避免 Settings 停留空配额或旧缓存。
    const shouldRefreshLimits =
      this.usageLimits.hasLimits(agentId) &&
      (!isAntigravity ||
        (this.ownHome(slot)
          ? slot.agyTokenPresent
          : antigravityLimitsRead(slot.signInMethod ?? methodId) === 'read')) &&
      !(slot.def.id === 'cline' && slot.account?.kind === 'api_key')
    if (shouldRefreshLimits) {
      this.usageLimits.refreshLimits(agentId, { force: true }).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: the plan limits read failed: ${agentError(error).message}`,
        )
      })
    }
    this.configWatch.forgetOptionsFailures(slot)
    if (this.configWatch.shouldRefreshAfterSignIn(slot, runtime)) this.scheduleOptionsRefresh(slot)
  }

  /** Stops the agent's sign-in in progress, whose `authenticate` then rejects. */
  cancelSignIn(agentId: AgentId): void {
    this.slots.get(agentId)?.signInAbort?.abort()
  }

  async logout(agentId: AgentId): Promise<void> {
    const slot = this.registeredSlot(agentId)
    await this.usageLimits.cancelAntigravityUsage(slot)
    const ownHome = slot.def.id === 'antigravity' ? this.ownHome(slot) : null
    if (ownHome) {
      this.agyLogin.cancel(agentId)
      const prevSignIn = slot.signIn
      const prevAccount = slot.account
      const prevTokenPresent = slot.agyTokenPresent
      const prevEmail = slot.agyEmail
      let remoteLogoutSucceeded = false
      let remoteLogoutError: unknown = null
      if (slot.runtime?.init.capabilities.logout) {
        try {
          await slot.runtime.connection.logout()
          remoteLogoutSucceeded = true
        } catch (error) {
          remoteLogoutError = error
        }
      }
      // Release idle and prepared sessions before stopping so the child releases token files
      // (especially on Windows), while leaving busy sessions untouched.
      if (this.hooks.liveSessions(agentId) > 0) {
        await this.hooks.accountChanged(agentId)
      }
      await this.stopIdleAgyAfterRelease(slot)
      try {
        await removeAgyLocalSignIn(ownHome, this.deps.platform)
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: failed to remove local Antigravity sign-in files: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
        const summary = await readAgyHomeTokenSummary(ownHome, this.deps.platform)
        let changed = false
        if (summary.usable) {
          if (!slot.agyTokenPresent) {
            slot.agyTokenPresent = true
            changed = true
          }
          if (slot.signIn !== 'signed-in') {
            slot.signIn = 'signed-in'
            changed = true
          }
          if (summary.email && slot.agyEmail !== summary.email) {
            slot.agyEmail = summary.email
            changed = true
          }
          if (!slot.account) {
            slot.account =
              prevAccount ??
              (summary.email || summary.tierDisplayName
                ? {
                    kind: 'account',
                    label: summary.tierDisplayName ?? '',
                    email: summary.email,
                  }
                : null)
            if (slot.account) changed = true
          }
        } else if (slot.signIn === 'required' && prevSignIn === 'signed-in') {
          slot.signIn = prevSignIn
          slot.account = prevAccount
          slot.agyTokenPresent = prevTokenPresent
          slot.agyEmail = prevEmail
          changed = true
        }
        if (changed) this.emit(slot)
        throw agyLocalLogoutError(slot.name, error, { remoteLogoutSucceeded, remoteLogoutError })
      }
      slot.proxyAuthGuardSeq++
      slot.proxySuppressedAuth = false
      slot.signIn = 'required'
      slot.credentialExpired = false
      slot.account = null
      slot.agyStateEpoch++
      slot.agyTokenPresent = false
      slot.agyEmail = null
      slot.agyPlanNeedsRefresh = false
      slot.agyLimitsReason = null
      slot.limitsUnsupported = false
      slot.agyOptionsAllowShrink = false
      slot.agyStaleCatalogProbedSignature = null
      slot.signInFile = null
      slot.answeredSignIn = null
      slot.signInAnswered = false
      accountMoved(slot)
      this.usageLimits.clearAntigravityLimitsDeferred(slot)
      this.emit(slot)
      await this.hooks.accountChanged(agentId)
      await this.stopIdleAgyAfterRelease(slot)
      if (remoteLogoutError !== null) {
        throw agyRemoteLogoutError(slot.name, remoteLogoutError)
      }
      return
    }
    const runtime = await this.ensureReady(agentId)
    if (!runtime.init.capabilities.logout) {
      throw new HostError('agent_unavailable', t('agent.noLogout', { agent: this.name(agentId) }))
    }
    try {
      await runtime.connection.logout()
    } catch (error) {
      throw agentError(error)
    }
    slot.proxyAuthGuardSeq++
    slot.proxySuppressedAuth = false
    slot.authenticatedRun = null
    slot.signIn = 'required'
    slot.credentialExpired = false
    slot.account = null
    slot.claudeTokenIdentityAuthoritative = false
    slot.claudeAuthStatusOAuthToken = false
    this.usageLimits.droid.resetCredentials(slot, { logout: true })
    slot.grokIdentityCache = null
    accountMoved(slot)
    processMoved(slot, this.hooks)
    this.usageLimits.clearAntigravityLimitsDeferred(slot)
    slot.answeredSignIn = null
    slot.signInAnswered = false
    if (slot.def.id === 'codex') {
      slot.codexLastAuthCredHash = null
    }
    if (slot.def.id === 'droid') await this.usageLimits.droid.onLogout(slot)
    if (slot.def.id === 'antigravity') {
      slot.agyStateEpoch++
      slot.agyUsesFileStorage = false
      slot.agyEmail = null
      slot.agyAcceptedEmail = null
      slot.agyPlanNeedsRefresh = false
      slot.agyLimitsReason = null
      slot.limitsUnsupported = false
      slot.agyOptionsAllowShrink = false
      slot.agyStaleCatalogProbedSignature = null
      slot.agyClearedIdentityKey = await this.usageLimits.captureAgyIdentityKey(slot)
    }
    this.emit(slot)
    await this.hooks.accountChanged(agentId)
    if (slot.def.id === 'antigravity') {
      await this.stopIdleAgyAfterRelease(slot)
    } else if (slot.def.id === 'codex') {
      await reconcileCodexAfterLogout(this.codexAuthSyncHost(), slot)
    }
  }

  private async stopIdleAgyAfterRelease(slot: Slot): Promise<void> {
    if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
      await this.hooks.dropPrepared(slot.id)
    }
    if (
      (slot.runtime || slot.launched || slot.starting) &&
      this.hooks.liveSessions(slot.id) === 0
    ) {
      await this.stopProcess(slot)
    }
  }

  /** Whether Kettu supports explicit local credential cleanup for this slot right now. */
  private canClearCredentials(slot: Slot): boolean {
    return slot.credentialExpired && slot.def.id === 'codebuddy' && !signsInWithKeyOnly(slot.id)
  }

  /**
   * Explicitly removes expired local credential files for an agent (currently default Codebuddy
   * Code) after a 401 failure so the user can sign in cleanly without stale cached credentials.
   */
  async clearCredentials(agentId: AgentId): Promise<void> {
    const slot = this.registeredSlot(agentId)
    if (slot.def.id !== 'codebuddy' || signsInWithKeyOnly(agentId)) {
      throw invalidParams(t('agent.noClearCredentials', { agent: slot.name }))
    }
    if (!slot.credentialExpired) {
      throw invalidParams(t('agent.credentialsNotExpired', { agent: slot.name }))
    }
    slot.signInAbort?.abort()
    await this.hooks.accountChanged(agentId)
    // Only count user sessions: hidden sessions run on expired credentials.
    if (slot.runtime && this.hooks.liveSessions(agentId) === 0) {
      await this.stopProcess(slot)
    }
    const env = this.deps.env.agentEnv(agentId)
    const home = this.configWatch.openCodeHome(env)
    const { removed } = await clearCodebuddyLocalCredentials({
      env,
      home,
      platform: this.deps.platform,
    })
    this.deps.diagnostics.event(
      agentId,
      'credentials cleared',
      removed.length > 0 ? `${removed.length} file(s)` : 'already absent',
    )
    slot.proxyAuthGuardSeq++
    slot.proxySuppressedAuth = false
    slot.signIn = 'required'
    slot.credentialExpired = false
    slot.account = null
    slot.accountRefused = false
    accountMoved(slot)
    this.usageLimits.clearAntigravityLimitsDeferred(slot)
    slot.answeredSignIn = null
    slot.signInAnswered = false
    this.emit(slot)
  }

  /** Starts an in-app `agy acp --login` flow for an Antigravity agent and returns its Google OAuth URL. */
  async startAntigravityLogin(agentId: AgentId): Promise<{ url: string }> {
    const slot = this.registeredSlot(agentId)
    if (slot.def.id !== 'antigravity') {
      throw invalidParams(t('agent.agyOnly', { agent: slot.name }))
    }
    await this.detectAll()
    await slot.h.binaryVersionAsked
    const detection = slot.h.detection
    if (!detection || detection.state !== 'available') {
      throw new HostError(
        'agent_unavailable',
        detection?.detail ?? t('agent.notInstalled', { agent: slot.name }),
      )
    }
    const ownHome = this.ownHome(slot)
    const version = this.programVersion(slot.h, detection.spec)
    if (ownHome && version && !supportsAgyIsolation(version)) {
      throw new HostError(
        'agent_unavailable',
        t('agent.agyIsolationTooOld', {
          version,
          minVersion: AGY_ISOLATION_MIN_VERSION,
        }),
      )
    }
    if (ownHome && slot.added?.sharedConfig) {
      await ensureSharedAgyConfig(ownHome, { platform: this.deps.platform })
    }
    const p = this.deps.platform === 'win32' ? path.win32 : path.posix
    const program = this.binaryProgram(slot)
    const geminiDir = ownHome ? p.join(ownHome, '.gemini') : null
    return await this.agyLogin.start({
      agentId,
      program,
      geminiDir,
      env: this.startEnv(slot),
      platform: this.deps.platform,
    })
  }

  /** Completes an in-app `agy acp --login` flow by delivering the authorization code or callback URL. */
  async finishAntigravityLogin(agentId: AgentId, code: string): Promise<{ email: string | null }> {
    const slot = this.registeredSlot(agentId)
    if (slot.def.id !== 'antigravity') {
      throw invalidParams(t('agent.agyOnly', { agent: slot.name }))
    }
    const ownHome = this.ownHome(slot)
    const prevClearedKey = slot.agyClearedIdentityKey
    if (!ownHome && !slot.agyClearedIdentityKey) {
      slot.agyClearedIdentityKey = await this.usageLimits.captureAgyIdentityKey(slot)
    }
    try {
      await this.agyLogin.finish(agentId, code)
    } catch (error) {
      slot.agyClearedIdentityKey = prevClearedKey
      throw error
    }
    if (ownHome) {
      const p = this.deps.platform === 'win32' ? path.win32 : path.posix
      await rm(p.join(ownHome, '.gemini', 'antigravity-cli', 'cache', 'acp-auth-state.json'), {
        force: true,
      }).catch(() => {})
    }
    await this.usageLimits.releaseAfterAntigravitySwitch(slot)
    // The usage reads' own folder may still name the account before in its logs.
    await this.usageLimits.cancelAntigravityUsage(slot)
    const { home } = this.usageLimits.antigravityHome(slot)
    const probeHome = antigravityUsageProbeHome(home, this.deps.platform)
    await rm(probeHome, { recursive: true, force: true }).catch(() => {})
    this.resetAntigravityAccountCache(slot, 'signed-in')
    await this.usageLimits.syncAntigravityIdentity(slot)
    if (slot.agyPlanNeedsRefresh || !slot.account?.label || !slot.account?.email) {
      await this.usageLimits.probeAntigravityPlan(slot, { allowShrink: true })
    }
    this.usageLimits.acceptSharedAccount(slot)
    this.emit(slot)
    this.hooks.signedIn(agentId)
    if (this.usageLimits.hasLimits(agentId)) {
      this.usageLimits
        .refreshLimits(agentId, { force: true, probePlan: false })
        .catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `${slot.name}: the plan limits read failed: ${agentError(error).message}`,
          )
        })
    }
    return { email: slot.account?.email ?? slot.agyEmail }
  }

  /** Clears cached Antigravity account/plan/limits fields before re-reading fresh sign-in state. */
  private resetAntigravityAccountCache(slot: Slot, signIn?: AgentStatus['signIn']): void {
    slot.accountRefused = false
    slot.credentialExpired = false
    if (signIn !== undefined) slot.signIn = signIn
    slot.agyStateEpoch++
    slot.agyUsesFileStorage = false
    slot.account = null
    slot.agyEmail = null
    slot.answeredSignIn = null
    slot.signInAnswered = false
    slot.agyPlanNeedsRefresh = true
    slot.agyOptionsAllowShrink = false
    slot.agyStaleCatalogProbedSignature = null
    accountMoved(slot)
    this.usageLimits.clearAntigravityLimitsDeferred(slot)
    this.usageLimits.resetLimitsBackoff(slot)
  }

  /** Cancels an active in-app `agy acp --login` process for `agentId`. */
  cancelAntigravityLogin(agentId: AgentId): void {
    this.agyLogin.cancel(agentId)
  }

  /** Probes an existing folder for Antigravity OAuth tokens, config and sessions. */
  async probeAntigravityFolder(folder: string): Promise<AgyFolderProbe> {
    return await probeAntigravityFolder(folder, this.deps.platform)
  }

  // Status.

  /**
   * The resolved executable for a binary harness: the active launch's program when running, else
   * detection's resolved CLI or spec executable, falling back to the display command.
   */
  private binaryProgram(slot: Slot): string {
    const running = slot.state === 'ready' || slot.state === 'starting' ? slot.launchSpec : null
    if (running && slot.def.launch.kind === 'binary') {
      return running.program ?? running.command
    }
    const detection = slot.h.detection
    if (detection?.state === 'available') {
      const resolved = binaryProgramOf(slot.def, detection)
      if (resolved) return resolved
    }
    return slot.h.binaryProgram ?? this.display(slot).command
  }

  private display(slot: Slot): CommandWords {
    const detection = slot.h.detection
    if (detection?.state === 'available') {
      const spec = slot.state === 'ready' || slot.state === 'starting' ? slot.launchSpec : null
      const shown = spec ?? detection.spec
      if (shown) return shown.display
    }
    const override = this.deps.settings().agents[slot.def.id]?.binaryPath ?? null
    return displayCommand(
      slot.def,
      this.deps.nodeRuntime,
      override,
      this.deps.adaptersDir,
      this.deps.sessionRouterPath ?? null,
      this.versionChoice(slot.h)?.wanted ?? null,
    )
  }

  /**
   * The agent's own folder, which Kettu sets in its harness's variable or flag: an added agent's,
   * or one a default agent was given before agents could be added; null at the harness's default.
   */
  private chosenFolder(slot: Slot): string | null {
    if (!carriesAgents(slot.def)) return null
    if (slot.added) return slot.added.configDir
    if (!slot.def.configVariable) return null
    return this.deps.settings().agents[slot.def.id]?.configDir ?? null
  }

  /**
   * The home folder of an agent whose harness moves its folder with a flag, for its commands that
   * take none: its own folder; null for the user's home folder.
   */
  private ownHome(slot: Slot): string | null {
    return slot.def.configFlag ? this.chosenFolder(slot) : null
  }

  /** The launch's words with the flag that gives the process the agent's own folder, if any. */
  private folderArgs(slot: Slot): string[] {
    const home = this.ownHome(slot)
    const flag = slot.def.configFlag
    if (!home || !flag) return []
    const paths = this.deps.platform === 'win32' ? path.win32 : path.posix
    return [flag.flag, paths.join(home, flag.under)]
  }

  /** Whether Kettu's MCP server is on for this agent, from the settings. */
  private kettuOn(agentId: AgentId): boolean {
    return !this.deps.settings().mcp.kettu.off.includes(agentId)
  }

  // API keys.

  /** 旧版按智能体独立填写的 API Key 迁移至统一模型服务商库后，清除历史标记位。 */
  clearLegacyApiKeyFlag(agentId: AgentId): void {
    const slot = this.slots.get(agentId)
    if (!slot || !slot.apiKey) return
    slot.apiKey = false
    this.remember()
    this.emit(slot)
  }

  /**
   * 为厂商专属智能体（DeepSeek Harness、Codebuddy Code、GLM Agent）写入独立 API Key。
   * Claude Code 与 Codex 统一使用模型服务商库管理。
   */
  async setApiKey(agentId: AgentId, input: ApiKeyInput): Promise<void> {
    const slot = this.registeredSlot(agentId)
    await this.detectAll()
    const wasRequired = slot.signIn === 'required'
    const checked = checkApiKey(input)
    if (slot.def.id === 'deepseek') {
      await writeDshKey(this.dshFolder(slot), checked.key)
    } else if (slot.def.id === 'codebuddy') {
      await writeCodebuddyKey(this.settingsFile(slot), checked)
    } else if (slot.def.id === 'glm') {
      await writeGlmKey(this.glmCredentialsPath(slot), checked.key)
    } else {
      throw invalidParams(t('agent.noApiKey', { agent: slot.def.name }))
    }
    this.deps.diagnostics.event(agentId, 'api key', 'set')
    slot.apiKey = true
    await this.credentialsChanged(slot)
    if (slot.def.id === 'glm') await this.readGlmSignIn(slot, { wasRequired })
  }

  /** 清理通过 `setApiKey` 为厂商专属智能体写入的 API Key。 */
  async clearApiKey(agentId: AgentId): Promise<void> {
    const slot = this.registeredSlot(agentId)
    await this.detectAll()
    if (slot.def.id === 'deepseek') await clearDshKey(this.dshFolder(slot))
    else if (slot.def.id === 'codebuddy') await clearCodebuddyKey(this.settingsFile(slot))
    else if (slot.def.id === 'glm') await clearGlmKey(this.glmCredentialsPath(slot))
    else throw invalidParams(t('agent.noApiKey', { agent: slot.def.name }))
    this.deps.diagnostics.event(agentId, 'api key', 'cleared')
    slot.apiKey = false
    await this.credentialsChanged(slot)
    if (slot.def.id === 'glm') await this.readGlmSignIn(slot)
  }

  async agentEnvChanged(agentId: AgentId): Promise<void> {
    const slot = this.registeredSlot(agentId)
    const wasRequired = slot.signIn === 'required'
    const key = slot.def.keySignIn
    slot.keySignInPending =
      key !== undefined && this.deps.envKeyIsSet?.(agentId, key.variable) === true
    // The next start signs in with the key, so a Google plan shown before no longer holds.
    if (slot.keySignInPending) slot.answeredSignIn = null
    if (slot.def.id === 'antigravity') this.usageLimits.decideSignIn(slot)
    await this.credentialsChanged(slot)
    if (slot.def.id === 'opencode' && slot.runtime) await this.stopOrDeferOpenCode(slot)
    if (slot.def.id === 'glm') await this.readGlmSignIn(slot, { wasRequired })
    if (slot.def.id === 'droid') await this.usageLimits.droid.onEnvChanged(slot)
    if (slot.def.id === 'claude-code') await this.syncClaudeConfiguredAccount(slot)
    if (slot.def.id === 'codex') await this.syncCodexLocalAccount(slot, { reconcileRuntime: true })
  }

  private async stopOrDeferOpenCode(slot: Slot): Promise<void> {
    if (activeSessionCount(slot, this.hooks) === 0) {
      if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
        await this.hooks.dropPrepared(slot.id)
      }
      if (liveSessionCount(slot, this.hooks) === 0) {
        await this.stopProcess(slot)
        return
      }
    }
    slot.openCodeRestartPending = true
  }

  /**
   * 内置或托管 Skills 变更后刷新 OpenCode 进程环境变量：空闲时立即回收以重新加载
   * `OPENCODE_CONFIG_CONTENT` 中的最新技能目录，有活跃会话时延后至空闲回收。
   */
  async openCodeSkillsChanged(): Promise<void> {
    for (const slot of this.slots.values()) {
      if (slot.def.id === 'opencode' && slot.runtime) await this.stopOrDeferOpenCode(slot)
    }
  }

  private glmCredentialsPath(slot: Slot): string {
    return glmCredentialsFile(this.deps.env.agentEnv(slot.id), os.homedir(), this.deps.platform)
  }

  /**
   * Reads GLM Agent's sign-in state from `Z_AI_API_KEY` or `credentials.json` without launching
   * the process. Stops an idle running process when credentials change so the next turn uses them.
   */
  private localKeySignInHost(): LocalKeySignInHost {
    return {
      platform: this.deps.platform,
      adaptersDir: this.deps.adaptersDir,
      homeDir: this.deps.homeDir,
      agentEnv: (id) => this.deps.env.agentEnv(id),
      envKeyIsSet: this.deps.envKeyIsSet,
      liveSessions: (id) => this.hooks.liveSessions(id),
      stopProcess: (s) => this.stopProcess(s),
      setAccount: (s, acct) => this.setAccount(s, acct),
      signedOut: (s, opts) => this.usageLimits.signedOut(s, opts),
      signedInHook: (id) => this.hooks.signedIn(id),
      logWarn: (message) => this.deps.diagnostics.log('warn', message),
      zcodeConfigContext: (s) => this.usageLimits.zcodeConfigContext(s),
    }
  }

  private readGlmSignIn(
    slot: Slot,
    options?: { afterSignIn?: boolean; wasRequired?: boolean },
  ): Promise<void> {
    return syncGlmSignIn(this.localKeySignInHost(), slot, options)
  }

  private readZCodeSignIn(slot: Slot, options?: { afterSignIn?: boolean }): Promise<void> {
    return syncZCodeSignIn(this.localKeySignInHost(), slot, options)
  }

  /**
   * Signs in with the key Kettu keeps once it changed: the agent reads it from its environment
   * only when asked to sign in with it. A failure is logged and leaves the sign-in to the user.
   */
  private async signInWithKey(
    slot: Slot,
    connection: AgentConnection,
    init: AgentInit,
    env: Env,
  ): Promise<void> {
    const key = slot.def.keySignIn
    if (!key || !slot.keySignInPending) return
    if (!getEnv(env, key.variable, this.deps.platform)) return
    if (!init.authMethods.some((method) => method.id === key.method)) return
    slot.keySignInPending = false
    try {
      await connection.authenticate(key.method, {
        openLink: () => {},
        signal: AbortSignal.timeout(this.timings.initializeMs),
      })
      slot.signIn = 'signed-in'
      slot.credentialExpired = false
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `${slot.name}: signing in with its key failed: ${(error as Error).message}`,
      )
    }
  }

  // Claude Code's common settings.

  /**
   * Whether `agentId` can offer Full access on this host right now. Claude Code disables
   * `bypassPermissions` when running as root unless `IS_SANDBOX=1` is set in its environment;
   * Antigravity depends on the initialized session router flag.
   */
  offersFullAccess(agentId: AgentId): boolean {
    const harness = harnessOf(agentId)
    if (!isRanked(harness)) return false
    if (harness === 'claude-code') {
      const slot = this.slots.get(agentId)
      const live = slot?.runtime?.connection
      if (live?.offersFullAccess) return live.offersFullAccess()
      return allowsBypassPermissions(slot ? this.startEnv(slot) : this.deps.env.agentEnv(agentId))
    }
    if (harness === 'antigravity') {
      const live = this.slots.get(agentId)?.runtime?.connection
      if (live?.offersFullAccess) return live.offersFullAccess()
    }
    return true
  }

  /**
   * The permission mode a new session of `agentId` opens with in `cwd` when Settings > Agents sets
   * none, or null for an unranked harness. For Claude Code and Codex this prefers the live
   * connection's config resolution and falls back to reading their settings files from disk.
   */
  async defaultMode(agentId: AgentId, cwd: string | null): Promise<string | null> {
    const harness = harnessOf(agentId)
    if (!isRanked(harness)) return null
    if (harness === 'pi' && !piPermissionModesEnabled(this.deps.settings())) return null
    if (harness === 'codex') {
      const slot = this.slots.get(agentId)
      if (!slot) return harnessDefaultMode(harness)
      const live = slot.runtime?.connection
      if (live?.defaultMode && cwd !== null) {
        try {
          return await live.defaultMode(cwd)
        } catch {
          // Fall through to reading config.toml from disk.
        }
      }
      try {
        const env = this.configWatch.openCodeEnv(slot)
        return await readCodexDefaultMode(env, {
          platform: this.deps.platform,
          home: this.configWatch.openCodeHome(env),
        })
      } catch {
        return harnessDefaultMode(harness)
      }
    }
    if (harness !== 'claude-code') return harnessDefaultMode(harness)
    const slot = this.slots.get(agentId)
    if (!slot) return harnessDefaultMode(harness)
    const live = slot.runtime?.connection
    if (live?.defaultMode && cwd !== null) {
      try {
        return await live.defaultMode(cwd)
      } catch {
        // Fall through to reading settings from disk.
      }
    }
    try {
      return await readClaudeDefaultMode(
        this.settingsFile(slot),
        cwd,
        this.offersFullAccess(agentId),
      )
    } catch {
      return harnessDefaultMode(harness)
    }
  }

  /** A Claude Code agent's auto-compact windows and prompt cache duration, from its settings file. */
  async claudeSettings(agentId: AgentId, listed: readonly ListedModel[]): Promise<ClaudeSettings> {
    const slot = this.claudeSlot(agentId)
    await this.detectAll()
    return readClaudeSettings(this.settingsFile(slot), listed)
  }

  /** Writes one of them into the settings file; a session opened later reads it. */
  async setClaudeSetting(agentId: AgentId, change: ClaudeSettingChange): Promise<void> {
    const slot = this.claudeSlot(agentId)
    await this.detectAll()
    await writeClaudeSetting(this.settingsFile(slot), change)
    this.deps.diagnostics.event(agentId, 'claude setting', change.setting)
  }

  private claudeSlot(agentId: AgentId): Slot {
    const slot = this.registeredSlot(agentId)
    if (slot.def.id !== 'claude-code') {
      throw invalidParams(t('agent.noSettings', { agent: slot.def.name }))
    }
    return slot
  }

  private readonly autoCompactPolicies = new Map<AgentId, AutoCompactPolicy | null>()

  // When an agent's harness compacts on its own.

  /** The agent's auto-compact setting, from its harness's own configuration. */
  async autoCompact(
    agentId: AgentId,
    config: readonly ConfigOption[] | undefined,
    codex: () => Promise<CodexRequest>,
  ): Promise<AutoCompactSettings> {
    return readAutoCompact(await this.compactPlace(agentId, config, codex))
  }

  /**
   * Cached effective auto-compact policy for a file-based harness (excluding Claude Code, Codex,
   * and Pi, whose connections resolve their own session-scoped thresholds natively).
   */
  async autoCompactPolicy(agentId: AgentId): Promise<AutoCompactPolicy | null> {
    if (this.autoCompactPolicies.has(agentId)) {
      return this.autoCompactPolicies.get(agentId) ?? null
    }
    const slot = this.slots.get(agentId)
    if (!slot || !takesAutoCompact(agentId)) return null
    const harness = slot.def.id
    if (harness === 'claude-code' || harness === 'codex' || harness === 'pi') return null
    const file = await this.existingSettingsFile(slot).catch(() => null)
    const policy = file ? await readAutoCompactPolicy(harness, file) : null
    this.autoCompactPolicies.set(agentId, policy)
    return policy
  }

  /** Writes one value there; a session opened later reads it. */
  async setAutoCompact(
    agentId: AgentId,
    change: AutoCompactChange,
    codex: () => Promise<CodexRequest>,
  ): Promise<void> {
    await writeAutoCompact(await this.compactPlace(agentId, undefined, codex), change)
    this.autoCompactPolicies.delete(agentId)
    this.deps.diagnostics.event(agentId, 'auto-compact', change.model === null ? 'all' : 'model')
  }

  private async compactPlace(
    agentId: AgentId,
    config: readonly ConfigOption[] | undefined,
    codex: () => Promise<CodexRequest>,
  ): Promise<CompactPlace> {
    const slot = this.registeredSlot(agentId)
    if (!takesAutoCompact(agentId)) {
      throw invalidParams(t('agent.noAutoCompact', { agent: slot.def.name }))
    }
    await this.detectAll()
    return {
      harness: slot.def.id,
      file: slot.def.id === 'codex' ? '' : await this.existingSettingsFile(slot),
      version: this.status(agentId).version,
      config,
      codex,
    }
  }

  // Codebuddy Code's site.

  /** A Codebuddy Code agent's site, from its settings file, and the shell variables over it. */
  async codebuddySettings(agentId: AgentId): Promise<CodebuddySettings> {
    const slot = this.codebuddySlot(agentId)
    await this.detectAll()
    const env = this.deps.env.agentEnv(slot.id)
    return {
      ...(await readCodebuddySite(this.settingsFile(slot))),
      shellOverrides: shellOverrides((name) => getEnv(env, name, this.deps.platform)),
    }
  }

  /** Writes the site into the settings file; the next start of the agent talks to it. */
  async setCodebuddySite(agentId: AgentId, change: CodebuddySiteChange): Promise<void> {
    const slot = this.codebuddySlot(agentId)
    await this.detectAll()
    await writeCodebuddySite(this.settingsFile(slot), change)
    this.deps.diagnostics.event(agentId, 'codebuddy site', change.site)
    await this.credentialsChanged(slot)
  }

  private codebuddySlot(agentId: AgentId): Slot {
    const slot = this.registeredSlot(agentId)
    if (slot.def.id !== 'codebuddy') {
      throw invalidParams(t('agent.noSite', { agent: slot.def.name }))
    }
    return slot
  }

  /** The agent's dsh home, where its `.credentials.yaml` lives. */
  private dshFolder(slot: Slot): string {
    const folder = this.configFolder(slot.id)
    if (!folder) throw new Error(t('agent.noConfigFolder', { agent: slot.name }))
    return folder
  }

  /** The first of the agent's settings files that exists, else the one it reads first. */
  private async existingSettingsFile(slot: Slot): Promise<string> {
    const { platform } = this.deps
    const env = this.deps.env.agentEnv(slot.id)
    const candidates =
      configLocations(
        slot.def.id,
        (name) => getEnv(env, name, platform),
        os.homedir(),
        platform,
        this.chosenFolder(slot),
      ).find((location) => location.id === 'settings')?.candidates ?? []
    for (const file of candidates) {
      if (
        await stat(file).then(
          (info) => info.isFile(),
          () => false,
        )
      )
        return file
    }
    if (!candidates[0]) throw new Error(t('agent.noSettingsFile', { agent: slot.name }))
    return candidates[0]
  }

  /** The agent's settings file, where Claude Code reads the variables of its `env`. */
  private settingsFile(slot: Slot): string {
    const { platform } = this.deps
    const env = this.deps.env.agentEnv(slot.id)
    const file = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      os.homedir(),
      platform,
      this.chosenFolder(slot),
    ).find((location) => location.id === 'settings')?.candidates[0]
    if (!file) throw new Error(t('agent.noSettingsFile', { agent: slot.name }))
    return file
  }

  /** The account and limits belong to the old credentials; idle sessions and process go with them. */
  private async credentialsChanged(slot: Slot): Promise<void> {
    slot.account = null
    slot.claudeTokenIdentityAuthoritative = false
    slot.claudeAuthStatusOAuthToken = false
    slot.providersReadAt = 0
    slot.providersNextReadAt = 0
    slot.balances = []
    slot.limits.clear()
    this.usageLimits.droid.resetCredentials(slot)
    slot.limitsReadAt = 0
    this.usageLimits.resetLimitsBackoff(slot)
    this.usageLimits.clearLimitsError(slot)
    slot.resets = null
    slot.resetsError = null
    slot.resetsReadAt = 0
    slot.signIn = 'unknown'
    slot.credentialExpired = false
    await this.hooks.accountChanged(slot.id)
    // Only count user sessions: hidden sessions run on the old credentials.
    if (slot.runtime && this.hooks.liveSessions(slot.id) === 0) await this.stopProcess(slot)
    this.emit(slot)
  }

  /** The configuration folder `env` gives the agent; null for an agent whose folder is fixed. */
  private configIn(slot: Slot, env: Env): RunningConfig | null {
    if (!carriesAgents(slot.def)) return null
    const { platform } = this.deps
    const chosen = this.chosenFolder(slot)
    const locations = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      os.homedir(),
      platform,
      chosen,
    )
    const folder = locations.find((location) => location.id === 'folder')?.candidates[0]
    return folder === undefined ? null : { folder, chosen }
  }

  private running(slot: Slot): boolean {
    return slot.state === 'ready' || slot.state === 'starting'
  }

  /** The configuration folder of the agent's running process; null while none runs. */
  runningConfig(agentId: AgentId): RunningConfig | null {
    const slot = this.slots.get(agentId)
    return slot && this.running(slot) ? slot.launchConfig : null
  }

  /** The configuration folder the environment gives the harness, without an agent's own. */
  environmentConfig(agentId: AgentId): string | null {
    const slot = this.slots.get(agentId)
    if (!slot?.def.configVariable) return null
    const { platform } = this.deps
    const env = this.deps.env.agentEnv()
    const locations = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      os.homedir(),
      platform,
    )
    return locations.find((location) => location.id === 'folder')?.candidates[0] ?? null
  }

  /** What a terminal sign-in runs: the command the agent names, or its launch command. */
  /** Shell syntax expected by the built-in terminal on this host (posix for Git Bash on Windows). */
  private terminalShellKind(): ShellKind {
    const { platform } = this.deps
    const configured =
      this.deps.settings().terminalShellPath ??
      (platform === 'win32' ? this.deps.env.get('SHELL') : null)
    return shellKindForPath(configured, platform)
  }

  /**
   * Launch args with trailing ACP launch flags (and any per-session router prefix) removed,
   * leaving only the runner/entry script arguments for invoking subcommands such as `login`.
   */
  private launchBaseArgs(slot: Slot, display: CommandWords): string[] {
    const { launch } = slot.def
    const launched =
      launch.kind === 'package'
        ? (launch.args ?? [])
        : launch.kind === 'binary' || launch.kind === 'uvx'
          ? launch.args
          : []
    let args = [...display.args]
    if (
      launched.length > 0 &&
      args.length >= launched.length &&
      launched.every((word, index) => args[args.length - launched.length + index] === word)
    ) {
      args = args.slice(0, args.length - launched.length)
    }
    if (
      launch.kind === 'package' &&
      launch.perSession &&
      this.deps.sessionRouterPath &&
      args[0] === this.deps.sessionRouterPath
    ) {
      // Router prefix is `[sessionRouterPath, ...sessionFlagArgs, node]` followed by the entry.
      args = args.length > 1 ? [args[args.length - 1]!] : []
    }
    return args
  }

  private signInCommand(
    slot: Slot,
    display: CommandWords,
    method: AuthMethodInfo,
    folderEnv: Record<string, string>,
    folderArgs: readonly string[],
  ): string {
    const env = { ...display.env, ...method.env, ...folderEnv }
    // ZCode Desktop 自带 CLI 在默认 display.env 中写入了默认个人配置路径，多账号隔离终端登录时需指向隔离目录。
    if (
      slot.def.id === 'zcode' &&
      folderEnv.ZCODE_DATA_BASE_DIR &&
      display.env?.[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR] &&
      !method.env?.[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]
    ) {
      env[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR] = zcodeProviderConfigFile(
        folderEnv,
        os.homedir(),
        this.deps.platform,
      )
    }
    const terminalShell = this.terminalShellKind()
    if (slot.def.id === 'kimi' && method.id === 'login') {
      const args = [...this.launchBaseArgs(slot, display), 'login']
      return formatCommand(
        { command: display.command, args, env },
        this.deps.platform,
        terminalShell,
      )
    }
    if (method.command) {
      const { platform } = this.deps
      const baseArgs = this.launchBaseArgs(slot, display)
      const reportsBareNode =
        isNodeBinary(method.command, platform) ||
        (slot.def.launch.kind === 'package' &&
          baseArgs.length > 0 &&
          sameCommandPath(method.command, display.command, platform))
      if (reportsBareNode) {
        const firstArg = method.args[0]
        const entry = baseArgs.at(-1)
        const alreadyHasScript = Boolean(
          firstArg &&
          ((entry && sameCommandPath(firstArg, entry, platform)) ||
            isNodeScriptArg(firstArg, platform)),
        )
        // Package harnesses launched via Node may report `process.execPath` (node) in
        // `_meta["terminal-auth"]`, dropping their entry script; fall back to launch command + script.
        if (
          !alreadyHasScript &&
          !(isNodeBinary(display.command, platform) && baseArgs.length === 0)
        ) {
          return formatCommand(
            { command: display.command, args: [...baseArgs, ...method.args], env },
            platform,
            terminalShell,
          )
        }
      }
      return formatCommand(
        { command: method.command, args: method.args, env },
        platform,
        terminalShell,
      )
    }
    return formatCommand(
      { command: display.command, args: [...display.args, ...method.args, ...folderArgs], env },
      this.deps.platform,
      terminalShell,
    )
  }

  status(agentId: AgentId): AgentStatus {
    const slot = this.slot(agentId)
    const { h } = slot
    const officialDisabled = this.isOfficialDisabled(slot.id)
    const gateway = this.deps.gateways?.view(slot.id)
    // Signed in with an API key or a cloud project, an Antigravity agent has no plan to read.
    const consoleSignIn =
      slot.def.id === 'antigravity' &&
      slot.signInMethod !== null &&
      !ANTIGRAVITY_PLAN_SIGN_INS.includes(slot.signInMethod)
    const agyLimitsReason =
      slot.def.id === 'antigravity' && slot.limits.size === 0 && slot.balances.length === 0
        ? slot.agyLimitsReason
        : null
    const adminManagedLimits = agyLimitsReason === 'administrator-managed'
    const limitsReason = consoleSignIn
      ? 'console-managed'
      : (agyLimitsReason ?? slot.def.limitsReason)
    const platform = this.deps.platform
    const display = this.display(slot)
    const init = slot.init
    const config = this.configIn(slot, this.deps.env.agentEnv(agentId))
    const active = this.running(slot) ? slot.launchConfig : null
    // The sign-in runs in a terminal without the folder, so its command carries the one in use.
    const signInFolder = (active ?? config)?.chosen
    const folderEnv: Record<string, string> = signInFolder
      ? folderEnvOf(slot.def, signInFolder)
      : {}
    const folderArgs = this.folderArgs(slot)
    if (folderArgs.length > 0) Object.assign(folderEnv, slot.def.addedEnv)
    // An added agent that signs in only with its key offers none of the agent's own methods.
    const declared = signsInWithKeyOnly(agentId) ? [] : (init?.authMethods ?? [])
    // Mistral Vibe offers its browser sign-in twice, under one name, once the client takes its page.
    const delegates = declared.some((method) => method.id === DELEGATED_SIGN_IN)
    const shown = declared.filter(
      (method) =>
        !slot.def.terminalLogins?.some((login) => login.replaces?.includes(method.id)) &&
        (!delegates || method.id !== 'browser-auth') &&
        !(slot.def.id === 'grok' && method.id === GROK_CACHED_SIGN_IN) &&
        // glm-acp-agent's `z-ai-api-key` authenticate() is a no-op and `z_ai_api_key` is handled
        // directly through GLM's credentials.json API key row and `--setup` terminal command.
        !(slot.def.id === 'glm' && (method.id === 'z-ai-api-key' || method.id === 'z_ai_api_key')),
    )
    const authMethods: AgentAuthMethod[] = shown.map((method) => ({
      id: method.id,
      // Grok names its browser sign-in just "Grok"; its description says what the button does.
      name: slot.def.id === 'grok' && method.description ? method.description : method.name,
      ...(method.description ? { description: method.description } : {}),
      type: method.type,
      ...(method.type === 'agent' && handsOverPage(slot.def, method.id) ? { delegated: true } : {}),
      ...(method.type === 'env' && method.envVars
        ? {
            envVars: method.envVars.map((variable) => ({
              ...variable,
              set: this.deps.envKeyIsSet?.(agentId, variable.name) ?? false,
            })),
          }
        : {}),
      ...(method.type === 'terminal'
        ? { command: this.signInCommand(slot, display, method, folderEnv, folderArgs) }
        : {}),
    }))
    const { keySignIn, terminalSignIn } = slot.def
    if (keySignIn) {
      let method = authMethods.find((item) => item.id === keySignIn.method)
      if (!method && !init && this.has(agentId) && h.detection?.state === 'available') {
        // The key can be set before the first start, which then signs in with it.
        method = { id: keySignIn.method, name: keySignIn.name, type: 'env' }
        authMethods.push(method)
      }
      if (method) {
        method.type = 'env'
        method.envVars = [
          {
            name: keySignIn.variable,
            optional: false,
            set: this.deps.envKeyIsSet?.(agentId, keySignIn.variable) ?? false,
          },
        ]
      }
    }
    if (terminalSignIn && this.has(agentId)) {
      const replaced = authMethods.filter((item) => terminalSignIn.replaces.includes(item.id))
      // agy 1.5.9 declares its terminal sign-in itself to a client that runs one; it goes first.
      const own = authMethods.find((item) => item.type === 'terminal')
      const kept = authMethods.filter((item) => !replaced.includes(item) && item !== own)
      // The program's own sign-in takes no folder flag, so an agent with a folder of its own would
      // sign the default agent in; such an agent signs in only through the one its launch declares.
      const terminalShell = this.terminalShellKind()
      const terminal: AgentAuthMethod | null =
        own ??
        (replaced.length > 0 && folderArgs.length === 0
          ? {
              id: `${slot.def.id}-terminal-login`,
              name: replaced.map((item) => item.name).join(' / '),
              type: 'terminal',
              command: formatCommand({ ...display, args: [] }, platform, terminalShell),
            }
          : null)
      authMethods.splice(0, authMethods.length, ...(terminal ? [terminal] : []), ...kept)
    }
    const terminalShell = this.terminalShellKind()
    if (
      slot.def.terminalLogins &&
      this.has(agentId) &&
      !signsInWithKeyOnly(agentId) &&
      h.detection?.state === 'available'
    ) {
      const logins: AgentAuthMethod[] = slot.def.terminalLogins
        .filter((login) => !authMethods.some((item) => item.id === login.id))
        .map((login) => ({
          id: login.id,
          name: t(login.name),
          description: t(login.description),
          type: 'terminal',
          command: formatCommand(
            {
              command: display.command,
              args: [...login.args],
              env: { ...display.env, ...folderEnv },
            },
            platform,
            terminalShell,
          ),
        }))
      authMethods.unshift(...logins)
    }
    if (
      slot.def.id === 'claude-code' &&
      this.has(agentId) &&
      !signsInWithKeyOnly(agentId) &&
      authMethods.length === 0 &&
      h.detection?.state === 'available'
    ) {
      // Expose terminal login before Claude's SDK connection initializes (including right after
      // native binary installation when the SDK package has not been downloaded yet).
      const env = this.deps.env.agentEnv(agentId)
      const cliVar = slot.def.cli?.variable
      const cliCommand =
        (this.running(slot) ? slot.launchSpec?.cli : null)?.trim() ||
        h.detection.spec?.cli?.trim() ||
        h.detection.cli?.path?.trim() ||
        (cliVar ? getEnv(env, cliVar, platform)?.trim() : undefined) ||
        slot.def.cli?.command ||
        'claude'
      for (const method of claudeAuthMethods(env, cliCommand, platform)) {
        authMethods.push({
          id: method.id,
          name: method.name,
          ...(method.description ? { description: method.description } : {}),
          type: method.type,
          ...(method.type === 'terminal'
            ? { command: this.signInCommand(slot, display, method, folderEnv, folderArgs) }
            : {}),
        })
      }
    }
    if (slot.def.id === 'gemini' && this.has(agentId) && authMethods.length === 0) {
      const launched = slot.def.launch.kind === 'package' ? (slot.def.launch.args ?? []) : []
      authMethods.push(
        {
          id: 'gemini-terminal-login',
          name: t('agent.signIn.terminal'),
          type: 'terminal',
          command: formatCommand(
            { ...display, args: display.args.slice(0, display.args.length - launched.length) },
            platform,
            terminalShell,
          ),
        },
        {
          id: 'gemini-api-key',
          name: 'Gemini API Key',
          type: 'env',
          envVars: [
            {
              name: 'GEMINI_API_KEY',
              optional: false,
              set: this.deps.envKeyIsSet?.(agentId, 'GEMINI_API_KEY') ?? false,
            },
          ],
        },
      )
    }
    if (slot.def.id === 'qwen' && this.has(agentId)) {
      // Kettu's own copy runs as node and its script, which stays; only the launch words go.
      const launched = slot.def.launch.kind === 'package' ? (slot.def.launch.args ?? []) : []
      authMethods.push({
        id: 'qwen-terminal-login',
        name: t('agent.signIn.subscription'),
        type: 'terminal',
        command: formatCommand(
          { ...display, args: display.args.slice(0, display.args.length - launched.length) },
          platform,
          terminalShell,
        ),
      })
    }
    if (slot.def.id === 'grok' && this.has(agentId)) {
      // Its browser sign-in opens on this computer; a device code also signs in from elsewhere.
      const launched = slot.def.launch.kind === 'package' ? (slot.def.launch.args ?? []) : []
      authMethods.push({
        id: 'grok-device-login',
        name: t('agent.signIn.deviceCode'),
        type: 'terminal',
        command: formatCommand(
          {
            ...display,
            args: [
              ...display.args.slice(0, display.args.length - launched.length),
              'login',
              '--device-auth',
            ],
          },
          platform,
          terminalShell,
        ),
      })
    }
    if (slot.def.id === 'cursor' && this.has(agentId)) {
      // Its own method only uses a sign-in made with its CLI, which runs in a terminal.
      authMethods.push({
        id: 'cursor-terminal-login',
        name: t('agent.signIn.terminal'),
        type: 'terminal',
        command: formatCommand(
          { ...display, args: [...display.args.filter((arg) => arg !== 'acp'), 'login'] },
          platform,
          terminalShell,
        ),
      })
    }
    if (slot.def.id === 'kilo') {
      const method = authMethods.find((item) => item.type === 'terminal')
      if (method) {
        method.command = formatCommand(
          { ...display, args: ['auth', 'login'] },
          platform,
          terminalShell,
        )
      }
    }
    if (slot.def.id === 'opencode' && this.has(agentId)) {
      authMethods.push({
        id: 'opencode-login',
        name: 'OpenCode login',
        type: 'terminal',
        command: formatCommand({ ...display, args: ['auth', 'login'] }, platform, terminalShell),
      })
    }
    if (slot.def.id === 'glm' && this.has(agentId)) {
      // Offer `--setup` in a terminal once an executable launch spec is available; always offer the
      // Settings API key entry so sessions and Settings › Agents work even before first install.
      const runnable =
        h.detection?.state === 'available' && (h.detection.spec !== null || this.running(slot))
      if (runnable) {
        authMethods.push({
          id: 'glm-setup',
          name: t('glm.auth.setup'),
          description: t('glm.auth.setupDescription'),
          type: 'terminal',
          command: formatCommand(
            { ...display, args: [...display.args, '--setup'] },
            platform,
            terminalShell,
          ),
        })
      }
      authMethods.push({
        id: 'glm-api-key',
        name: t('glm.auth.apiKey'),
        description: t('glm.auth.apiKeyDescription'),
        type: 'env',
        envVars: [],
      })
    }
    if (slot.def.id === 'zcode' && this.has(agentId) && authMethods.length === 0) {
      // 未启动连接前也提前暴露托管 OAuth（Z.AI / BigModel）与终端回退命令，便于在设置页直接一键登录。
      const runnable =
        h.detection?.state === 'available' && (h.detection.spec !== null || this.running(slot))
      if (runnable) {
        for (const method of zcodeAuthMethods()) {
          authMethods.push({
            id: method.id,
            name: method.name,
            ...(method.description ? { description: method.description } : {}),
            type: method.type,
            ...(method.type === 'agent' && handsOverPage(slot.def, method.id)
              ? { delegated: true }
              : {}),
            ...(method.type === 'terminal'
              ? { command: this.signInCommand(slot, display, method, folderEnv, folderArgs) }
              : {}),
          })
        }
      }
    }
    if (
      slot.def.id === 'pi' &&
      this.has(agentId) &&
      !authMethods.some((method) => method.type === 'terminal')
    ) {
      // 未启动连接前也提前暴露终端配置入口，避免 slot.init 为空时设置页和会话页的登录/添加厂商按钮消失。
      const runnable =
        h.detection?.state === 'available' && (h.detection.spec !== null || this.running(slot))
      if (runnable) {
        authMethods.push({
          id: PI_SIGN_IN_METHOD,
          name: t('pi.auth.terminal'),
          description: t('pi.auth.terminalDescription'),
          type: 'terminal',
          command: formatCommand(
            {
              command: display.command,
              args: [],
              env: { ...display.env, ...folderEnv },
            },
            platform,
            terminalShell,
          ),
        })
      }
    }
    if (this.has(agentId) && !signsInWithKeyOnly(agentId)) {
      const runnable =
        h.detection?.state === 'available' && (h.detection.spec !== null || this.running(slot))
      this.usageLimits.droid.appendFallbackAuthMethods(slot, authMethods, runnable)
    }
    const harnessSettings = this.deps.settings().agents[slot.def.id]
    const disabled = this.isDisabled(agentId)
    const uninstalled = harnessSettings?.uninstalled === true
    const capabilities =
      init?.capabilities ?? rememberedCapabilities(slot, { disabled, uninstalled })
    const { launch } = slot.def
    const detection = h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    const quiet = !this.updateChecksOn()
    const hidden = quiet && !this.checkedByHand
    const update = hidden ? null : this.updateOf(h)
    const installed = detection?.state === 'available' ? detection.release : undefined
    const color = slot.added ? agentColor(this.deps.settings().addedAgents, slot.id) : null
    // One too old to run needs its update, whether or not newer versions are looked for.
    const cliVersion =
      hidden && detection?.cli?.problem?.kind !== 'too-old' ? null : this.cliUpdateVersion(h)
    const cliCommand = cliVersion ? (this.cliCommands.get(h) ?? null) : null
    const own = this.ownProgram(h, init?.version ?? null)
    const replaces = this.replacesInstall(h)
    const program = programOf(slot.def)
    const cliCommandName =
      slot.def.cli?.command ?? own?.command ?? (replaces ? program?.command : undefined)
    const unused = detection?.unused
    const resolvedVersion =
      (this.running(slot) ? init?.version : null) ??
      detection?.cli?.version ??
      h.binaryVersion ??
      init?.version ??
      installed?.version ??
      null
    const protocolVersion =
      resolvedVersion ??
      (launch.kind === 'package'
        ? ((adapter?.current ?? adapter?.fallback)?.version ??
          (detection?.state === 'available' ? (detection.spec?.version ?? null) : null))
        : null)
    const activeProtocol = protocolFor(
      slot.def,
      this.deps,
      slot.protocol ??
        preferredProtocol(slot.def, protocolVersion, this.programRule(h), slot.preferredFailed),
    )
    const reportedProtocol =
      slot.protocol !== null ||
      this.deps.protocols?.[slot.def.id] !== undefined ||
      !slot.def.preferred ||
      protocolVersion !== null
        ? activeProtocol
        : null
    const agyOwnHome = slot.def.id === 'antigravity' ? this.ownHome(slot) : null
    const isolation: AgyIsolationInfo | undefined =
      slot.def.id === 'antigravity'
        ? (() => {
            const p = platform === 'win32' ? path.win32 : path.posix
            const loginLine: CommandLine = {
              command: display.command,
              args: [
                'acp',
                '--login',
                ...(agyOwnHome ? ['--gemini-dir', p.join(agyOwnHome, '.gemini')] : []),
              ],
              ...(agyOwnHome ? { env: { [AGY_FILE_TOKEN_ENV]: '1' } } : {}),
            }
            const terminalCommand = agyOwnHome
              ? formatCommand(
                  {
                    command: display.command,
                    args: [],
                    env: {
                      [AGY_FILE_TOKEN_ENV]: '1',
                      ...(platform === 'win32'
                        ? { USERPROFILE: agyOwnHome }
                        : { HOME: agyOwnHome }),
                    },
                  },
                  platform,
                  terminalShell,
                )
              : null
            return {
              mode: agyOwnHome ? 'file' : 'keychain',
              supported: resolvedVersion === null ? true : supportsAgyIsolation(resolvedVersion),
              minVersion: AGY_ISOLATION_MIN_VERSION,
              sharedConfig: slot.added?.sharedConfig === true,
              tokenPresent: agyOwnHome ? slot.agyTokenPresent : slot.signIn === 'signed-in',
              terminalCommand,
              loginCommands: {
                posix: formatCommandForShell(loginLine, 'posix'),
                powershell: formatCommandForShell(loginLine, 'powershell'),
                cmd: formatCommandForShell(loginLine, 'cmd'),
              },
            }
          })()
        : undefined
    const forkSession =
      capabilities !== undefined
        ? (capabilities.forkSession ?? false)
        : slot.def.id === 'antigravity' && agyVersionSupportsFork(resolvedVersion)
    const forkAtMessage =
      capabilities !== undefined
        ? (capabilities.forkAtMessage ?? false)
        : slot.def.id === 'antigravity' && agyVersionSupportsForkAtMessage(resolvedVersion)
    // Keep fallback enabled on Antigravity so cached pre-1.5.28 replies without messageId still fork.
    const forkAtMessageFallback = slot.def.id === 'antigravity' && forkSession
    const rewind =
      init?.capabilities !== undefined
        ? init.capabilities.rewind === true
        : (capabilities?.rewind ?? false) ||
          (slot.def.id === 'antigravity' &&
            forkAtMessage &&
            agyVersionSupportsForkAtMessage(resolvedVersion))
    // Null until a start or a cached one says whether the agent takes MCP over HTTP.
    const mcpHttp =
      init?.capabilities.mcpHttp ??
      (slot.def.id === 'zcode' && (resolvedVersion ?? slot.initRecord?.version ?? null) !== null
        ? supportsZCodeMcp(resolvedVersion ?? slot.initRecord?.version ?? null)
        : (capabilities?.mcpHttp ?? null))
    return {
      id: slot.id,
      name: slot.name,
      harnessId: slot.def.id,
      harnessName: slot.def.name,
      isDefault: !slot.added && !slot.def.plugin,
      ...(slot.def.plugin ? { plugin: slot.def.plugin } : {}),
      registered: this.has(agentId),
      uninstalled,
      uninstallCommand: slot.added ? null : (this.programUninstall(h)?.command ?? null),
      hidden: !slot.added && harnessSettings?.hidden === true,
      disabled,
      ...(color ? { color } : {}),
      apiKey:
        slot.def.id === 'deepseek' || slot.def.id === 'codebuddy' || slot.def.id === 'glm'
          ? { set: slot.apiKey, providers: false }
          : null,
      state: slot.state,
      // A running process reports the version it started on; once stopped, the binary's current
      // version on disk takes over so external upgrades show without waiting for another start.
      // Kettu's own install names its release when the program reports no version of its own.
      version: resolvedVersion,
      // None runs while the user's own program runs in its place.
      package:
        launch.kind === 'package' && !replaces
          ? {
              name: launch.package,
              version:
                (adapter?.current ?? adapter?.fallback)?.version ??
                this.versionChoice(h)?.wanted ??
                '',
              // An install below the floor runs too, when the floor cannot be installed.
              installed: !!(adapter?.current ?? adapter?.fallback),
              ...(launch.library ? { isSdk: true as const } : {}),
            }
          : null,
      release: installed
        ? { version: installed.version, registry: this.release(h) !== null }
        : null,
      signIn: slot.signIn,
      ...(slot.credentialExpired ? { credentialExpired: true } : {}),
      ...(this.canClearCredentials(slot) ? { canClearCredentials: true } : {}),
      authMethods,
      canLogout:
        !slot.account?.localConfig &&
        ((capabilities?.logout ?? false) ||
          (agyOwnHome !== null && slot.agyTokenPresent) ||
          (slot.def.id === 'zcode' &&
            slot.signIn === 'signed-in' &&
            h.detection?.state === 'available')),
      account: this.usageLimits.droid.accountForStatus(slot.account),
      ...(gateway ? { gateway } : {}),
      ...(slot.def.id === 'opencode'
        ? {
            providers: officialDisabled
              ? slot.providers.map((provider) =>
                  provider.usage !== null ? { ...provider, usage: null } : provider,
                )
              : slot.providers,
            providersError: officialDisabled ? null : slot.providersError,
          }
        : {}),
      ...(slot.def.id === 'pi' ? { modelProviders: slot.modelProviders } : {}),
      ...(slot.def.id === 'deepseek' ? { balance: officialDisabled ? null : slot.balance } : {}),
      ...(!officialDisabled && slot.balances.length ? { balances: slot.balances } : {}),
      ...(limitsReason ? { limitsReason } : {}),
      ...(slot.def.modelApi ? { modelApiReason: slot.def.modelApi.unsupported } : {}),
      ...(officialDisabled ? { officialDisabled: true } : {}),
      ...(this.hasUsableBoundProvider(slot.id) ? { hasUsableProvider: true } : {}),
      // An agent in a folder of its own keeps its sign-in and sessions apart from the vendor's apps.
      ...(slot.def.id === 'antigravity' && isolation ? { isolation } : {}),
      ...(slot.def.sharesSignIn &&
      !(this.ownHome(slot) ?? (slot.def.id === 'zcode' ? this.chosenFolder(slot) : null))
        ? { sharesSignIn: true }
        : {}),
      ...(slot.def.movedAccounts
        ? {
            movedAccounts: {
              to: slot.def.movedAccounts.to,
              audience: t(slot.def.movedAccounts.audience),
              refused: slot.accountRefused,
            },
          }
        : {}),
      ...(slot.def.harnessNote &&
      (!slot.def.harnessNote.platforms || slot.def.harnessNote.platforms.includes(platform))
        ? {
            harnessNote: {
              title: t(slot.def.harnessNote.title),
              body: t(slot.def.harnessNote.body),
            },
          }
        : {}),
      limits: officialDisabled ? [] : [...slot.limits.values()],
      ...(!officialDisabled && limitsPending(slot) ? { limitsPending: true } : {}),
      ...(!officialDisabled && slot.limitsError ? { limitsError: slot.limitsError } : {}),
      ...(!officialDisabled && slot.limitsError && slot.limitsErrorAction
        ? { limitsErrorAction: slot.limitsErrorAction }
        : {}),
      ...(!officialDisabled && slot.limitsAwaitRun && slot.signIn !== 'required'
        ? { limitsAwaitRun: true }
        : {}),
      ...(!officialDisabled && slot.resets ? { resets: slot.resets } : {}),
      ...(!officialDisabled && slot.resetsError ? { resetsError: slot.resetsError } : {}),
      detail: slot.detail ?? h.adapterNote,
      reason:
        unavailable(slot.state) && detection?.state !== 'available' ? detection?.reason : null,
      installNotice: slot.def.install.notice ? t(slot.def.install.notice) : null,
      installUrl: unavailable(slot.state) ? slot.def.install.url : null,
      progress:
        slot.state === 'starting' || slot.state === 'installing' ? slot.progress.lastLines(5) : [],
      launchCommand: formatCommand(display, platform),
      protocol: reportedProtocol,
      binaryOverride: harnessSettings?.binaryPath ?? null,
      ...(detection?.movedBinary ? { movedBinary: detection.movedBinary } : {}),
      binaryCommand: launch.kind === 'binary' ? launch.command : null,
      program,
      unusedProgram:
        unused && program
          ? {
              command: program.command,
              path: unused.installed.path,
              version: unused.installed.version,
              why: unused.why,
            }
          : null,
      binaryPath:
        launch.kind === 'binary' && detection?.state === 'available'
          ? binaryProgramOf(slot.def, detection)
          : null,
      update,
      updateCheckedAt: hidden ? null : this.checkedAt(h),
      ...(quiet ? { updateChecksOff: true as const } : {}),
      automatic: this.automaticStatus(h),
      versionWarning: this.versionWarning(h),
      failedVersion: h.failed
        ? { version: h.failed.version, reason: h.failed.reason, runs: this.ownVersion(h) }
        : null,
      // Skipped when every update on offer was dismissed: Kettu's package's and the CLI's. With the
      // checks off each is, so clients that do not know the setting show no notice either.
      updateSkipped:
        (quiet || !update || sameUpdate(update, h.skipped)) &&
        (quiet || !cliVersion || cliVersion === h.cliSkipped) &&
        (!!update || !!cliVersion),
      task: h.task ? { ...h.task, progress: h.taskOutput.lastLines(5) } : null,
      installMethods: h.installPlans.map(({ id, label, command, available }) => ({
        id,
        label,
        command,
        available,
      })),
      cli: cliCommandName
        ? {
            command: cliCommandName,
            installed: detection?.cli ?? own?.installed ?? null,
            method: h.cliMethod,
            update: cliVersion && cliCommand ? { version: cliVersion, command: cliCommand } : null,
            checkable: this.canCheckProgram(h),
            newerVersion: cliVersion,
            ...(cliVersion && !cliCommand ? { manual: manualUpdate(h) } : {}),
            reinstall: programBroken(h) ? this.cliCommands.get(h) : undefined,
          }
        : null,
      configDir: config
        ? { runs: config.folder, active: active?.folder ?? null, created: !!slot.added?.created }
        : null,
      kettuServer: {
        runs: this.kettuOn(slot.id),
        active: this.running(slot) ? (slot.runtime?.kettu ?? null) : null,
      },
      skills: takesSkills(slot.id, this.kettuOn(slot.id)),
      // A running process keeps the server it started with; the setting is for the next start.
      followsTerminals:
        ((this.running(slot) ? slot.runtime?.kettu : null) ?? this.kettuOn(slot.id)) &&
        mcpHttp !== false &&
        offersTerminalFollow(this.deps.settings().mcp.kettu),
      capabilities: {
        loadSession: capabilities?.loadSession ?? false,
        listSessions: capabilities?.listSessions ?? false,
        ...(supportsDiskDiscovery(slot.def.id)
          ? { diskDiscovery: true, diskListAllSessions: true }
          : {}),
        ...(() => {
          if (capabilities?.listAllSessions === true) return { listAllSessions: true }
          if (capabilities?.listAllSessions === false || !capabilities?.listSessions) return {}
          // Fallback for cached sessions written before `listAllSessions` was persisted: infer only
          // for Codex and ACP protocols, never for explicit `false` or non-ACP preferred protocols.
          return activeProtocol === 'codex-app-server' ||
            activeProtocol === 'acp' ||
            activeProtocol === 'acp-folders' ||
            activeProtocol === 'acp-providers'
            ? { listAllSessions: true }
            : {}
        })(),
        resumeSession: capabilities?.resumeSession ?? false,
        closeSession: capabilities?.closeSession ?? false,
        deleteSession: capabilities?.deleteSession ?? false,
        forkSession,
        forkAtMessage,
        ...(forkAtMessageFallback ? { forkAtMessageFallback: true } : {}),
        steering: capabilities?.steering ?? false,
        ...(capabilities?.quickReply ? { quickReply: true } : {}),
        ...(rewind ? { rewind: true } : {}),
        ...(capabilities?.rewindFiles ? { rewindFiles: true } : {}),
        ...(capabilities?.branches || slot.def.protocol === 'pi-rpc' ? { branches: true } : {}),
        ...(capabilities?.additionalDirectories !== undefined
          ? { additionalDirectories: capabilities.additionalDirectories }
          : {}),
        reports: this.usageLimits.hasLimits(slot.id) && !consoleSignIn && !adminManagedLimits,
        context: this.usageLimits.hasContext(slot.id),
        liveContext: this.driver(slot).reads?.context === true || slot.def.readsContext === true,
        ...(this.driver(slot).reads?.contextEstimates || slot.def.contextEstimates
          ? { contextEstimates: true }
          : {}),
        account:
          slot.def.id === 'opencode' ||
          (slot.def.reportsAccount ?? false) ||
          (capabilities?.authStatus ?? false),
        mcpHttp,
        prompt: capabilities?.prompt ?? null,
      },
    }
  }

  statuses(): AgentStatus[] {
    return this.ids(true).map((agentId) => this.status(agentId))
  }

  /**
   * Pure read-only snapshot of cached per-account subscription quota state across configured
   * agent slots (in-memory and disk-restored cache only; never spawns processes or makes network
   * requests).
   */
  cachedUsageLimits(agentId?: AgentId): CachedAgentUsageSnapshot[] {
    const build = (slot: Slot): CachedAgentUsageSnapshot => {
      const consoleSignIn =
        slot.def.id === 'antigravity' &&
        slot.signInMethod !== null &&
        !ANTIGRAVITY_PLAN_SIGN_INS.includes(slot.signInMethod)
      const agyLimitsReason =
        slot.def.id === 'antigravity' && slot.limits.size === 0 && slot.balances.length === 0
          ? slot.agyLimitsReason
          : null
      const adminManagedLimits = agyLimitsReason === 'administrator-managed'
      const limitsReason = consoleSignIn
        ? 'console-managed'
        : (agyLimitsReason ?? slot.def.limitsReason ?? null)
      return {
        agentId: slot.id,
        harnessId: slot.def.id,
        agentName: slot.name,
        harnessName: slot.def.name,
        registered: this.has(slot.id),
        disabled: this.isDisabled(slot.id),
        hasLimits: this.usageLimits.hasLimits(slot.id) && !consoleSignIn && !adminManagedLimits,
        limitsUnsupported: slot.limitsUnsupported,
        limitsReason,
        signIn: slot.signIn,
        account: slot.account ? { ...slot.account } : null,
        accountIdentity: slot.account?.email ?? slot.agyEmail ?? null,
        limits: [...slot.limits.values()].map((limit) => ({
          ...limit,
          ...(limit.amount ? { amount: { ...limit.amount } } : {}),
          ...(limit.models ? { models: [...limit.models] } : {}),
        })),
        limitsReadAt: slot.limitsReadAt > 0 ? slot.limitsReadAt : null,
      }
    }

    if (agentId !== undefined) {
      const slot = this.slots.get(agentId)
      if (!slot || this.isOfficialDisabled(slot.id)) return []
      if (!this.has(slot.id) && slot.limits.size === 0) return []
      return [build(slot)]
    }

    const snapshots: CachedAgentUsageSnapshot[] = []
    for (const slot of this.slots.values()) {
      if (this.isOfficialDisabled(slot.id)) continue
      const registered = this.has(slot.id)
      const hasCached = slot.limits.size > 0
      const hasSignedInAccount =
        slot.signIn === 'signed-in' || (slot.account !== null && slot.account.kind !== 'none')
      if (
        hasCached ||
        (registered &&
          !this.isDisabled(slot.id) &&
          this.usageLimits.hasLimits(slot.id) &&
          hasSignedInAccount)
      ) {
        snapshots.push(build(slot))
      }
    }
    return snapshots
  }

  /**
   * When the harness's versions were last checked: npm/Homebrew/HTTP check, or for one running
   * Kettu's own install with a target, the last read of the Registry's listing or the manifest;
   * null for a harness whose own installer updates it without a checkable source.
   */
  private checkedAt(h: Harness): number | null {
    if (!this.checksUpdates(h)) return null
    const ownsInstall =
      h.detection === null ||
      !!this.release(h) ||
      (h.def.launch.kind === 'package' && !this.replacesInstall(h))
    const reads = [this.listingReadAt, this.manifestReadAt].filter((at) => at !== null)
    const read = ownsInstall && this.targeted(h) && reads.length > 0 ? Math.max(...reads) : null
    const programChecked =
      this.userProgram(h) !== null && !this.canCheckProgram(h) && !ownsInstall ? null : h.checkedAt
    if (read === null || programChecked === null) return read ?? programChecked
    return Math.max(read, programChecked)
  }

  /** How Kettu's own install follows its target, for its page; null for the other harnesses. */
  private automaticStatus(h: Harness): AgentStatus['automatic'] {
    // The user's own program, found in place of Kettu's install, keeps its own updates.
    const theirs =
      (h.def.launch.kind === 'binary' && h.detection?.state === 'available' && !this.release(h)) ||
      this.replacesInstall(h)
    if (!this.targeted(h) || theirs) return null
    const update = this.targetUpdate(h)
    const running = this.ownVersion(h)
    const back = !!update && !!running && compareVersions(update.adapterVersion, running) < 0
    const target = update ? this.target(h) : null
    return {
      on: this.automatic(h),
      moved: h.moved,
      back,
      ...(back && running ? { backReason: this.moveReason(h, running) } : {}),
      follows: followsRegistry(h.def) ? 'registry' : 'kettu',
      ...(target && unhashed(target) ? { noChecksum: true as const } : {}),
    }
  }

  /** The files of the adapter version in use, for diagnostics. */
  async adapterFiles(agentId: AgentId): Promise<{ installed: unknown; lock: unknown } | null> {
    const detection = this.slots.get(agentId)?.h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    if (!adapter) return null
    const dir = adapter.current?.dir ?? adapter.fallback?.dir
    return dir ? readInstallFiles(dir) : null
  }

  /** The raw capabilities of each agent's last `initialize`, for diagnostics. */
  rawCapabilities(agentId: AgentId): unknown {
    return this.slots.get(agentId)?.init?.raw ?? null
  }

  /** Without those of external accounts, which only their Bots know. */
  ids(all = false): AgentId[] {
    const shown = [...this.slots.values()].filter((slot) => !slot.def.external)
    return shown.flatMap(({ id }) => (all || this.has(id) ? [id] : []))
  }

  /**
   * The user's own program of the agent's harness and the agent's environment, for the harness's
   * own commands such as Claude Code's `plugin`; null when detection found no program.
   */
  async harnessProgram(agentId: AgentId): Promise<{ program: string; env: Env } | null> {
    const slot = this.registeredSlot(agentId)
    await this.detectAll()
    const program = this.userProgram(slot.h)
    return program ? { program: program.path, env: this.deps.env.agentEnv(agentId) } : null
  }

  /** The agent's own configuration folder, as the agent resolves it; null when it has none. */
  configFolder(agentId: AgentId): string | null {
    const slot = this.slots.get(agentId)
    if (!slot) return null
    const { platform } = this.deps
    const env = this.deps.env.agentEnv(agentId)
    const locations = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      this.deps.homeDir ?? os.homedir(),
      platform,
      this.chosenFolder(slot),
    )
    return locations.find((location) => location.id === 'folder')?.candidates[0] ?? null
  }

  /** Recent exit status and stderr from this agent's current or just-ended run. */
  exitContext(agentId: AgentId): { info: ExitInfo | null; stderr: string } {
    const slot = this.slots.get(agentId)
    if (!slot) return { info: null, stderr: '' }
    const stderr = slot.runStderr.toString()
    if (slot.lastExit) return { info: slot.lastExit.info, stderr }
    const child =
      slot.lastChildExit && Date.now() - slot.lastChildExit.at < 10_000 ? slot.lastChildExit : null
    return { info: child?.info ?? null, stderr }
  }

  private onStderr(slot: Slot, text: string, generation?: number): void {
    this.deps.diagnostics.stderr(slot.id, text)
    slot.runStderr.push(text)
    if (
      (generation === undefined || slot.runGeneration === generation) &&
      protocolFor(slot.def, this.deps, slot.protocol) === 'codex-app-server' &&
      slot.launched &&
      (slot.runtime || slot.failStart) &&
      !this.stopped &&
      !slot.intentionalStop
    ) {
      const fatalReason = codexFatalRuntimeStderr(slot.runStderr.toString())
      if (fatalReason) {
        void this.terminateUnresponsive(slot, slot.launched, fatalReason)
      }
    }
    if (
      harnessOf(slot.id) === 'antigravity' &&
      slot.runtime &&
      !this.stopped &&
      isAgyPoisonedModelError(text)
    ) {
      this.deps.diagnostics.event(slot.id, 'agy model table error', text.trim().slice(0, 200))
      if (!slot.runtime.init.capabilities.closeSession || this.hooks.liveSessions(slot.id) === 0) {
        slot.unhealthyRestartPending = true
        if (liveSessionCount(slot, this.hooks) === 0) {
          this.scheduleUnhealthyPendingFlush(slot)
        }
      }
    }
    if (slot.state === 'starting') {
      if (slot.def.id === 'gemini' && slot.onStartAuthPrompt && isGeminiOAuthPromptStderr(text)) {
        const trigger = slot.onStartAuthPrompt
        slot.onStartAuthPrompt = null
        trigger()
      }
      this.onProgress(slot, text)
    }
  }

  /** npm's output while installing, or the agent's stderr while starting. */
  private onProgress(slot: Slot, text: string): void {
    if (slot.state === 'installing') this.deps.diagnostics.stderr(slot.id, text)
    slot.progress.push(text)
    // Progress lines arrive fast while npm downloads; a few status events a second is enough.
    slot.progressTimer ??= setTimeout(() => {
      slot.progressTimer = null
      this.emit(slot)
    }, this.timings.progressMs)
  }

  /**
   * Sends the status of the slot and of the other agents of its harness that changed, since a
   * harness's detection, task and updates show in each of them.
   */
  private emit(slot: Slot): void {
    const { h } = slot
    if (slot.def.external) return
    slot.agyAcceptedEmail ??= this.usageLimits.sharedAntigravityEmail(slot)
    if (h.task?.state === 'failed' && this.taskSettled(h)) h.task = null
    void this.refreshCliCommand(h)
    for (const agent of this.agentsOf(h)) {
      const status = this.status(agent.id)
      this.signInCommandsOf.set(agent.id, signInCommandsIn(status))
      const json = agentStatusBroadcastKey(status)
      if (json !== agent.lastStatus) {
        agent.lastStatus = json
        this.deps.status(status)
      }
      const remembered = rememberedJson(agent, this.isOfficialDisabled(agent.id))
      if (remembered !== agent.remembered) {
        agent.remembered = remembered
        this.remember()
      }
    }
    const update = updateJson(h)
    if (update !== h.rememberedUpdate) {
      h.rememberedUpdate = update
      this.rememberUpdates()
    }
    const commands = this.signInCommands()
    const commandsJson = JSON.stringify(commands)
    if (commandsJson !== this.lastAuthCommands) {
      this.lastAuthCommands = commandsJson
      this.deps.authCommands(commands)
    }
  }

  /** Sends what changed in any agent, once for each harness, as an emit covers all of its agents. */
  private emitAll(): void {
    const slots = [...this.slots.values()].filter((slot) => !slot.def.external)
    for (const slot of slots) {
      slot.agyAcceptedEmail ??= this.usageLimits.sharedAntigravityEmail(slot)
    }
    for (const slot of new Map(slots.map((slot) => [slot.h, slot])).values()) this.emit(slot)
  }

  /** The sign-in commands of all agents; only what an emit does not cover is worked out here. */
  private signInCommands(): string[] {
    const of = (id: AgentId): string[] => {
      const known = this.slot(id).def.external ? undefined : this.signInCommandsOf.get(id)
      if (known) return known
      const commands = signInCommandsIn(this.status(id))
      this.signInCommandsOf.set(id, commands)
      return commands
    }
    return [...new Set(this.ids(true).flatMap(of))]
  }

  /**
   * The command that updates the user's program, worked out once a newer version is known: it
   * looks up tools such as brew on PATH, which `status` does not wait for.
   */
  private async refreshCliCommand(h: Harness): Promise<void> {
    const version = programBroken(h) ? 'reinstall' : this.cliUpdateVersion(h)
    if (!version) {
      this.cliCommandKeys.delete(h)
      this.cliCommands.delete(h)
      return
    }
    const mine = this.userProgram(h)
    const key = [
      version,
      h.cliMethod,
      h.cliGlobal?.dir,
      h.cliBrewCask,
      h.cliExternallyManaged ? '1' : '0',
      h.cliOtherManager,
      mine?.path,
      h.cliChannel,
      h.detection?.cliCustomLauncher ? '1' : '0',
    ].join('\0')
    if (this.cliCommandKeys.get(h) === key) return
    this.cliCommandKeys.set(h, key)
    const plan = await this.cliUpdatePlan(h).catch(() => null)
    if (this.cliCommandKeys.get(h) !== key) return
    if (plan && (plan.run || version !== 'reinstall')) this.cliCommands.set(h, plan.command)
    else this.cliCommands.delete(h)
    this.emit(this.home(h))
  }

  private remember(): void {
    if (!this.deps.remember) return
    const agents: AgentsFile['agents'] = {}
    for (const [agentId, slot] of this.slots) {
      const entry = rememberedEntry(slot, this.isOfficialDisabled(agentId))
      if (entry) agents[agentId] = entry
    }
    this.deps.remember({ version: 1, agents })
  }

  private rememberUpdates(): void {
    if (!this.deps.rememberUpdates) return
    const agents: AgentUpdatesFile['agents'] = {}
    for (const [harnessId, h] of this.harnesses) {
      const entry = updateEntry(h)
      if (entry) agents[harnessId] = entry
    }
    this.deps.rememberUpdates({ version: 1, agents })
  }

  private emitProcesses(): void {
    this.deps.processes(this.processes())
  }

  processes(): AgentProcess[] {
    const running = new Map<AgentRun, Slot>(this.accountServers)
    for (const slot of this.slots.values()) {
      for (const run of this.processesOf(slot)) running.set(run, slot)
    }
    for (const [run, slot] of this.givenUp) running.set(run, slot)
    return [...running].flatMap(([run, slot]) =>
      run.pid != null ? [{ agentId: slot.id, pid: run.pid, startedAt: run.startedAt }] : [],
    )
  }
}
