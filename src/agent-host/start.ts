// The agent host's process, whatever runs it: main's messages in over the control channel, the
// host's out, and each client's port as it connects. index.ts runs it in Electron's utility
// process, node-main.ts under Node.js.

import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { HostEvent } from '@shared/agent-host'
import { setLogLevel, setPerfSampling, setVerboseRecords, writeLog } from '@shared/log/process-log'
import { emitHostScaleBaseline, hostMemory, noteHostAliveProbe, startAgentHostPerf } from './perf'
import { ARTIFACT_ID } from '@shared/artifacts'
import type { AttachmentGrant } from '@shared/attachments'
import { parseSessionBrowserTabs, type SessionBrowserTab } from '@shared/browser'
import { isControlOutcome } from '@shared/control'
import { isAgentId } from '@shared/thread'
import type { HostToMain, MainToHost } from '@shared/host-control'
import type { AgentToPluginHost } from '@shared/plugin-host'
import { isProtocolBridgeFailureCode } from '@shared/protocol-bridge'
import type { ControlChannel, PortChannel } from '@shared/port-channel'
import type { FromPort, PortReady } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import { configureAgyWorker } from './acp/agy-worker-client'
import type { ProtocolBridgeAnswer } from './bridge'
import { createGitService } from './git'
import { AgentHost } from './host'
import { EarlyPort } from './host/early-port'
import type { HostOptions } from './host/options'
import { noteCodeRead } from './host/startup'
import { because } from './spawn-counts'
import { nodeThreadWorker } from './threads/store'
import { coreUsageWorkers } from './usage/core-worker'
import { CoreProgram } from './core/program'
import { nodeUsageWorker, type UsageWorkerFactory } from './usage/store'

export interface StartedAgentHost {
  /**
   * A window's port, or a paired device's when `device` names it; it is served once the host has
   * started, and closed if it never was. With `events`, the port takes only those events. An
   * `early` one gets the answers a host that still starts can give, and hears when it has started.
   */
  connect(
    port: PortChannel<FromPort<HostEvent> | PortReady>,
    device: PortDevice | null,
    events?: readonly string[] | null,
    windowId?: number | null,
    early?: boolean,
  ): void
  /** The plugin host's port, once that process is ready. */
  connectPluginHost(port: PortChannel<AgentToPluginHost>): void
}

function isGrant(value: unknown): value is AttachmentGrant {
  if (typeof value !== 'object' || value === null) return false
  const { grantId, path, kind } = value as Record<string, unknown>
  return (
    typeof grantId === 'string' &&
    typeof path === 'string' &&
    (kind === 'file' || kind === 'folder')
  )
}

function isHostDecision(value: unknown): value is 'session' | 'project' | 'deny' | 'timeout' {
  return value === 'session' || value === 'project' || value === 'deny' || value === 'timeout'
}

function protocolBridgeAnswerOf(message: { path: unknown; error: unknown }): ProtocolBridgeAnswer {
  if (typeof message.path === 'string' && message.path.length > 0) {
    return { path: message.path, error: null }
  }
  const error = message.error as { code?: unknown; message?: unknown } | null
  return {
    path: null,
    error: {
      code: isProtocolBridgeFailureCode(error?.code) ? error.code : 'unknown',
      message: typeof error?.message === 'string' ? error.message : 'The install failed',
    },
  }
}

/** Stand-ins for the services external Bots are at (`tools/fake-external`), for development. */
function fakeExternalOf(env: NodeJS.ProcessEnv): HostOptions['fakeExternal'] {
  const { KETTU_FAKE_MUSED: mused, KETTU_FAKE_CODEX: codex, KETTU_FAKE_EXTERNAL: server } = env
  return {
    ...(mused ? { mused } : {}),
    ...(codex ? { codex } : {}),
    ...(server ? { server } : {}),
  }
}

export function startAgentHost(control: ControlChannel<MainToHost, HostToMain>): StartedAgentHost {
  noteCodeRead()
  const send = (message: HostToMain): void => control.send(message)
  let host: Promise<AgentHost> | null = null
  let createdHost: AgentHost | null = null
  let userDataPath: string | null = null
  const perfMonitor = startAgentHostPerf({
    getUserDataPath: () => userDataPath,
    getScale: () => createdHost?.perfScaleCounts() ?? null,
  })

  function init(message: Extract<MainToHost, { type: 'host:init' }>): void {
    if (host) {
      writeLog('warn', 'host', 'host:init arrived twice; ignored')
      return
    }
    configureAgyWorker(message.agyWorkerPath ?? null)
    userDataPath = message.userDataPath
    const usageWorker: UsageWorkerFactory = (file) =>
      nodeUsageWorker(new Worker(message.usageWorkerPath, { workerData: { file } }))
    const core = message.corePath
      ? new CoreProgram(message.corePath, (level, text) => writeLog(level, 'host', text))
      : null
    host = AgentHost.start({
      userDataPath: message.userDataPath,
      appVersion: message.appVersion,
      platform: message.platform,
      nodeRuntime: message.nodeRuntime,
      fakeAgentPath: message.fakeAgentPath,
      sessionRouterPath: message.sessionRouterPath,
      clineHostPath: message.clineHostPath,
      mcpBridgePath: message.mcpBridgePath ?? null,
      processControlPath: message.processControlPath ?? null,
      mcpCommandPath: message.mcpCommandPath ?? null,
      appImagePath: message.appImagePath ?? null,
      settings: message.settings,
      baseEnv: process.env,
      // A development run keeps its installs apart from the installed app's.
      ...(message.isPackaged ? {} : { harnessesDir: join(message.userDataPath, 'harnesses') }),
      computer: message.computer ?? null,
      ...(message.userAgent ? { userAgent: message.userAgent } : {}),
      accountId: message.accountId ?? null,
      canResolveSystemProxy: message.canResolveSystemProxy === true,
      hasMainBrowser: message.hasMainBrowser === true,
      isDesktopApp: message.isDesktopApp === true,
      ...(typeof message.liveActivityEnabled === 'boolean'
        ? { liveActivityEnabled: message.liveActivityEnabled }
        : {}),
      holdTasks: message.holdTasks === true,
      replacesSilent: message.replacesSilent === true,
      send,
      exit: () => setImmediate(() => process.exit(0)),
      onCreated: (created) => {
        createdHost = created
      },
      git: (deps) => createGitService(deps),
      ...(message.isPackaged ? {} : { fakeExternal: fakeExternalOf(process.env) }),
      mirrorTraffic: !message.isPackaged && process.env.KETTU_ACP_LOG === '1',
      threadWorker: (data) =>
        nodeThreadWorker(new Worker(message.threadWorkerPath, { workerData: data })),
      usageWorker: core ? coreUsageWorkers(core, usageWorker) : usageWorker,
      ...(core ? { core } : {}),
    })
    host.then(
      () => {
        if (userDataPath) {
          void emitHostScaleBaseline(userDataPath, createdHost?.perfScaleCounts() ?? undefined)
        }
      },
      (error: unknown) => {
        // Without its state the host cannot run; main restarts it with backoff.
        console.error('Agent host failed to start:', error)
        // What it sent about the failure leaves first.
        setTimeout(() => process.exit(1), 100)
      },
    )
  }

  function withHost(run: (host: AgentHost) => unknown): boolean {
    if (!host) {
      writeLog('warn', 'host', 'A message arrived before host:init')
      return false
    }
    void host.then(run)
    return true
  }

  /**
   * Delivers `*-result` replies and `connectPluginHost` directly to the constructed host instance
   * without waiting for `AgentHost.start()` to settle, preventing circular deadlocks if any
   * startup call awaits IPC or wakes a plugin.
   */
  function withCreatedHost(run: (host: AgentHost) => unknown): boolean {
    if (createdHost) {
      run(createdHost)
      return true
    }
    return withHost(run)
  }

  // A rejection must not end the host, which serves every session.
  process.on('unhandledRejection', (reason) => {
    writeLog('error', 'host', `Unhandled rejection: ${(reason as Error)?.stack ?? String(reason)}`)
  })

  control.onMessage((message) => {
    switch (message.type) {
      case 'host:init':
        because('start', () => init(message))
        break
      case 'host:alive':
        noteHostAliveProbe()
        send({ type: 'host:alive', ...hostMemory() })
        break
      case 'host:settings':
        withHost((h) => h.updateSettings(message.settings))
        break
      case 'host:market-keys':
        withHost((h) =>
          h.setMarketKeys(
            message.values,
            message.oauth,
            message.agentEnv,
            message.pluginSecrets,
            message.backupKey,
            message.botWebhookSecrets,
            message.botChannelSecrets,
            message.providerKeys,
            message.providerKeysPlainText,
            message.providerKeyAddresses,
          ),
        )
        break
      case 'host:ssh-vault':
        withHost((h) => h.setSshVault(message.vault))
        break
      case 'host:ssh-secrets':
        withHost((h) => h.setSshSecrets(message.secrets))
        break
      case 'host:market-account':
        withHost((h) => h.setMarketAccount(message.account))
        break
      case 'host:account':
        if (message.accountId === null || typeof message.accountId === 'string') {
          const { accountId } = message
          withHost((h) => h.setAccount(accountId))
        }
        break
      case 'host:artifact-claim-owner':
        if (
          ARTIFACT_ID.test(String(message.id)) &&
          typeof message.accountId === 'string' &&
          message.accountId.length > 0
        ) {
          const { id, accountId } = message
          withHost((h) => h.claimArtifactOwner(id, accountId))
        }
        break
      case 'market-result':
        if (
          Number.isSafeInteger(message.callId) &&
          typeof message.answer === 'object' &&
          message.answer !== null
        ) {
          withCreatedHost((h) => h.marketResult(message.callId, message.answer))
        }
        break
      case 'settings-result':
        if (
          Number.isSafeInteger(message.callId) &&
          typeof message.answer === 'object' &&
          message.answer !== null
        ) {
          withCreatedHost((h) => h.settingsResult(message.callId, message.answer))
        }
        break
      case 'theme-result':
        if (
          Number.isSafeInteger(message.callId) &&
          typeof message.answer === 'object' &&
          message.answer !== null
        ) {
          withCreatedHost((h) => h.themeResult(message.callId, message.answer))
        }
        break
      case 'mcp-backup-key-result':
        if (
          Number.isSafeInteger(message.callId) &&
          (message.error === null || typeof message.error === 'string')
        ) {
          withCreatedHost((h) => h.mcpBackupKeyResult(message.callId, message.error))
        }
        break
      case 'mcp-install-result':
        if (
          Number.isSafeInteger(message.callId) &&
          (message.error === null || typeof message.error === 'string')
        ) {
          withCreatedHost((h) => h.mcpInstallResult(message.callId, message.error))
        }
        break
      case 'plugin-secret-result':
        if (
          Number.isSafeInteger(message.callId) &&
          (message.error === null || typeof message.error === 'string')
        ) {
          withCreatedHost((h) => h.pluginSecretResult(message.callId, message.error))
        }
        break
      case 'bot-webhook-secret-result':
        if (
          Number.isSafeInteger(message.callId) &&
          (message.error === null || typeof message.error === 'string')
        ) {
          withCreatedHost((h) => h.botWebhookSecretResult(message.callId, message.error))
        }
        break
      case 'bot-channel-secret-result':
        if (
          Number.isSafeInteger(message.callId) &&
          (message.error === null || typeof message.error === 'string')
        ) {
          withCreatedHost((h) => h.botChannelSecretResult(message.callId, message.error))
        }
        break
      case 'provider-key-result':
        if (
          Number.isSafeInteger(message.callId) &&
          (message.error === null || typeof message.error === 'string')
        ) {
          withCreatedHost((h) => h.providerKeyResult(message.callId, message.error))
        }
        break
      case 'trash-result':
        if (
          Number.isSafeInteger(message.callId) &&
          (message.error === null || typeof message.error === 'string')
        ) {
          withCreatedHost((h) => h.trashResult(message.callId, message.error))
        }
        break
      case 'reveal-path-result':
        if (Number.isSafeInteger(message.callId) && typeof message.ok === 'boolean') {
          withCreatedHost((h) => h.revealPathResult(message.callId, message.ok))
        }
        break
      case 'open-browser-result':
        if (Number.isSafeInteger(message.callId) && typeof message.ok === 'boolean') {
          withCreatedHost((h) => h.openBrowserResult(message.callId, message.ok))
        }
        break
      case 'plugin-system-result':
        if (Number.isSafeInteger(message.callId)) {
          withCreatedHost((h) => h.pluginSystem.answered(message.callId, message.answer))
        }
        break
      case 'plugin-system-event':
        withCreatedHost((h) => h.pluginSystem.happened(message.event))
        break
      case 'decision-render-result':
        if (
          Number.isSafeInteger(message.callId) &&
          (message.pngBase64 === null || typeof message.pngBase64 === 'string')
        ) {
          withCreatedHost((h) =>
            h.decisionRenderResult(
              message.callId,
              message.pngBase64,
              typeof message.width === 'number' ? message.width : undefined,
              typeof message.height === 'number' ? message.height : undefined,
            ),
          )
        }
        break
      case 'file-access-probe-result':
        if (Number.isSafeInteger(message.callId)) {
          withCreatedHost((h) => h.fileAccessProbeResult(message.callId, message.status))
        }
        break
      case 'file-access-pick-copy-result':
        if (Number.isSafeInteger(message.callId)) {
          withCreatedHost((h) =>
            h.fileAccessPickCopyResult(message.callId, {
              ...(message.copied ? { copied: message.copied } : {}),
              ...(message.cancelled ? { cancelled: message.cancelled } : {}),
              ...(message.error ? { error: message.error } : {}),
            }),
          )
        }
        break
      case 'file-access-copy-protected-result':
        if (Number.isSafeInteger(message.callId)) {
          withCreatedHost((h) =>
            h.fileAccessCopyProtectedResult(message.callId, message.copiedPath, message.error),
          )
        }
        break
      case 'file-access-reopen-result':
        if (Number.isSafeInteger(message.callId)) {
          withCreatedHost((h) =>
            h.fileAccessReopenResult(message.callId, message.ok, message.error),
          )
        }
        break
      case 'protocol-bridge-progress':
        if (Number.isSafeInteger(message.callId) && Number.isFinite(message.percent)) {
          withCreatedHost((h) => h.protocolBridgeProgress(message.callId, message.percent))
        }
        break
      case 'protocol-bridge-stop':
        withCreatedHost((h) => void h.protocolBridge.halt())
        break
      case 'protocol-bridge-result':
        if (Number.isSafeInteger(message.callId)) {
          const answer = protocolBridgeAnswerOf(message)
          withCreatedHost((h) => h.protocolBridgeResult(message.callId, answer))
        }
        break
      case 'proxy-result':
        if (
          Number.isSafeInteger(message.callId) &&
          (message.proxy === null || typeof message.proxy === 'string')
        ) {
          withCreatedHost((h) => h.proxyResult(message.callId, message.proxy))
        }
        break
      case 'host:busy-request':
        withHost((h) => h.busy(message.requestId))
        break
      case 'host:external-mcp-status-request':
        withHost(
          (h) =>
            void h.externalMcpStatusForHost(
              message.requestId,
              message.rotateToken === true,
              message.retry === true,
            ),
        )
        break
      case 'host:update-resume-request':
        withHost((h) => h.updateResumeSnapshot(message.requestId))
        break
      case 'host:sync-changes-request':
        withHost((h) => {
          h.syncedChanges.flush()
          send({ type: 'host:sync-changes', requestId: message.requestId })
        })
        break
      case 'host:sync-snapshot-request':
        if (Number.isSafeInteger(message.requestId)) {
          withHost((h) => void h.readConfigSyncSnapshot(message.requestId))
        }
        break
      case 'host:storage-rebuild-search-request':
        if (Number.isSafeInteger(message.requestId)) {
          const dispatched = withHost((h) => void h.rebuildSearchIndex(message.requestId))
          if (!dispatched) {
            send({
              type: 'host:storage-rebuild-search',
              requestId: message.requestId,
              ok: false,
              error: 'Agent host is not ready',
            })
          }
        }
        break
      case 'host:prepare-agent-remove-request':
        if (Number.isSafeInteger(message.requestId) && isAgentId(message.agentId)) {
          const { requestId, agentId, release } = message
          const dispatched = withHost((h) => {
            void h.prepareAgentRemove(agentId, release === true).then(
              () => send({ type: 'host:prepare-agent-remove', requestId, ok: true }),
              (error: unknown) =>
                send({
                  type: 'host:prepare-agent-remove',
                  requestId,
                  ok: false,
                  error: error instanceof Error ? error.message : String(error),
                }),
            )
          })
          if (!dispatched) {
            send({ type: 'host:prepare-agent-remove', requestId, ok: true })
          }
        }
        break
      case 'host:sync-apply-request':
        if (
          Number.isSafeInteger(message.requestId) &&
          typeof message.request === 'object' &&
          message.request !== null
        ) {
          withHost((h) => void h.applyConfigSyncChanges(message.requestId, message.request))
        }
        break
      case 'host:sync-backend-call':
        if (
          Number.isSafeInteger(message.requestId) &&
          typeof message.call === 'object' &&
          message.call !== null
        ) {
          const { requestId, call } = message
          const dispatched = withHost((h) => void h.handleSyncBackendCall(requestId, call))
          if (!dispatched) {
            send({
              type: 'host:sync-backend-result',
              requestId,
              answer: { ok: false, code: 'unavailable', message: 'Agent host is not ready' },
            })
          }
        }
        break
      case 'host:report-request':
        if (Number.isSafeInteger(message.requestId)) withHost((h) => void h.report(message))
        break
      case 'host:grant':
        if (Array.isArray(message.grants)) {
          withHost((h) => h.grant(message.requestId, message.grants.filter(isGrant)))
        }
        break
      case 'host:artifact-content-request':
        withHost((h) => h.artifactContent(message.requestId, message.id, message.version))
        break
      case 'host:artifact-list-request':
        withHost((h) => h.artifactList(message.requestId))
        break
      case 'host:artifact-import-request':
        withHost((h) => h.artifactImport(message.requestId, message.path, message.project))
        break
      case 'host:artifact-runtime':
        if (
          Number.isSafeInteger(message.requestId) &&
          ARTIFACT_ID.test(String(message.artifactId))
        ) {
          withHost((h) => h.artifactRuntime(message.requestId, message.artifactId, message.message))
        }
        break
      case 'host:artifact-runtime-cancel':
        if (Number.isSafeInteger(message.requestId)) {
          withHost((h) => h.artifactRuntimeCancel(message.requestId))
        }
        break
      case 'host:artifact-export-request':
        withHost((h) =>
          h.artifactExport(
            message.requestId,
            message.id,
            message.version,
            message.format,
            Number.isSafeInteger(message.sheet) ? message.sheet : undefined,
            message.results,
            message.diagrams,
          ),
        )
        break
      case 'host:artifact-embedded-diagrams-request':
        withHost((h) => h.artifactEmbeddedDiagrams(message.requestId, message.id, message.version))
        break
      case 'browser-result':
        if (Number.isSafeInteger(message.callId)) {
          withCreatedHost((h) => h.browserResult(message.callId, message.result, message.error))
        }
        break
      case 'device-result':
        if (Number.isSafeInteger(message.callId) && typeof message.answer === 'object') {
          withCreatedHost((h) => h.deviceResult(message.callId, message.answer))
        }
        break
      case 'host:reconcile-device-leases':
        if (
          Number.isSafeInteger(message.requestId) &&
          Array.isArray(message.sessionIds) &&
          message.sessionIds.every((id) => typeof id === 'string')
        ) {
          const dispatched = withHost((h) =>
            h.reconcileDeviceLeases(message.requestId, message.sessionIds),
          )
          if (!dispatched) {
            send({
              type: 'host:device-leases-reconciled',
              requestId: message.requestId,
              endedSessionIds: [],
            })
          }
        }
        break
      case 'terminal-result':
        if (Number.isSafeInteger(message.callId) && typeof message.answer === 'object') {
          withCreatedHost((h) => h.terminalResult(message.callId, message.answer))
        }
        break
      case 'bot-remote-result':
        if (Number.isSafeInteger(message.callId) && typeof message.answer === 'object') {
          withCreatedHost((h) => h.botRemoteResult(message.callId, message.answer))
        }
        break
      case 'host:bot-remote-event':
        if (typeof message.event === 'object' && message.event !== null) {
          withHost((h) => h.botRemoteEvent(message.event))
        }
        break
      case 'host-bridge-result':
        if (Number.isSafeInteger(message.callId) && typeof message.answer === 'object') {
          withCreatedHost((h) => h.hostBridgeResult(message.callId, message.answer))
        }
        break
      case 'host:bridge-event':
        if (typeof message.event === 'object' && message.event !== null) {
          withHost((h) => h.hostBridgeEvent(message.event))
        }
        break
      case 'plugin-remote-result':
        if (
          Number.isSafeInteger(message.callId) &&
          typeof message.answer === 'object' &&
          message.answer !== null
        ) {
          withCreatedHost((h) => h.pluginRemoteResult(message.callId, message.answer))
        }
        break
      case 'host:plugin-remote-message':
        if (
          typeof message.pluginId === 'string' &&
          typeof message.fromHostId === 'string' &&
          typeof message.channel === 'string'
        ) {
          const { pluginId, fromHostId, channel, payload } = message
          withHost((h) => h.deliverPluginRemoteMessage(pluginId, fromHostId, channel, payload))
        }
        break
      case 'host:browser-waiting':
        if (Number.isSafeInteger(message.callId) && typeof message.waiting === 'boolean') {
          withHost((h) => h.browserWaiting(message.callId, message.waiting))
        }
        break
      case 'host:browser-origin-ask':
        if (Number.isSafeInteger(message.requestId)) {
          withHost((h) =>
            h.browserOriginAsked(message.requestId, message.sessionId, message.origin),
          )
        }
        break
      case 'host:browser-origin-answer':
        if (Number.isSafeInteger(message.requestId) && isHostDecision(message.decision)) {
          withHost((h) => h.browserOriginSettled(message.requestId, message.decision))
        }
        break
      case 'host:device-handed-back':
        if (
          typeof message.sessionId === 'string' &&
          Number.isSafeInteger(message.durationMs) &&
          message.durationMs >= 0
        ) {
          withHost((h) => h.deviceHandedBack(message.sessionId, message.durationMs))
        }
        break
      case 'host:terminal-handed-back':
        if (
          typeof message.sessionId === 'string' &&
          Number.isSafeInteger(message.durationMs) &&
          message.durationMs >= 0
        ) {
          withHost((h) => h.terminalHandedBack(message.sessionId, message.durationMs))
        }
        break
      case 'host:browser-handed-back':
        if (
          typeof message.sessionId === 'string' &&
          Number.isSafeInteger(message.durationMs) &&
          message.durationMs >= 0
        ) {
          withHost((h) => h.browserHandedBack(message.sessionId, message.durationMs))
        }
        break
      case 'host:browser-ask-answered':
        if (typeof message.sessionId === 'string' && isControlOutcome(message.outcome)) {
          withHost((h) => h.browserAskAnswered(message.sessionId, message.outcome))
        }
        break
      case 'host:browser-tabs': {
        const tabs = parseSessionBrowserTabs(message.tabs)
        if (typeof message.sessionId === 'string' && message.sessionId.length > 0 && tabs) {
          const { sessionId } = message
          withHost((h) => h.browserTabsChanged(sessionId, tabs))
        }
        break
      }
      case 'host:browser-tabs-sync': {
        const raw = message.sessions
        if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
          const sessions: Record<string, SessionBrowserTab[]> = {}
          let valid = true
          for (const [id, value] of Object.entries(raw)) {
            if (id.length === 0) {
              valid = false
              break
            }
            const tabs = parseSessionBrowserTabs(value)
            if (!tabs) {
              valid = false
              break
            }
            sessions[id] = tabs
          }
          if (valid) withHost((h) => h.browserTabsSynced(sessions))
        }
        break
      }
      case 'host:browser-bound': {
        if (
          Array.isArray(message.sessionIds) &&
          message.sessionIds.every((id): id is string => typeof id === 'string' && id.length > 0)
        ) {
          const sessionIds = [...message.sessionIds]
          withHost((h) => h.browserBound(sessionIds))
        }
        break
      }
      case 'host:power':
        withHost((h) => h.power(message.state))
        break
      case 'host:color-mode':
        if (message.mode === 'light' || message.mode === 'dark') {
          withHost((h) => h.setColorMode(message.mode))
        }
        break
      case 'host:battery':
        if (typeof message.onBattery === 'boolean') {
          const { onBattery } = message
          withHost((h) => h.battery(onBattery))
        }
        break
      case 'host:computer-control':
        if (
          typeof message.sessionId === 'string' &&
          (message.action === 'take-over' ||
            message.action === 'hand-back' ||
            message.action === 'stop')
        ) {
          withHost((h) => h.computerControl(message.sessionId, message.action))
        }
        break
      case 'host:computer-frame-request':
        if (Number.isSafeInteger(message.requestId)) {
          withHost((h) => h.computerFrame(message.requestId))
        }
        break
      case 'host:log-level':
        if (message.level === 'debug' || message.level === 'info') setLogLevel(message.level)
        if (typeof message.verbose === 'boolean') setVerboseRecords(message.verbose)
        if (typeof message.perf === 'boolean') setPerfSampling(message.perf)
        break
      case 'host:permission-answer':
        if (
          typeof message.sessionId === 'string' &&
          typeof message.requestId === 'string' &&
          typeof message.optionId === 'string'
        ) {
          withHost((h) =>
            h.answerPermission(message.sessionId, message.requestId, message.optionId),
          )
        }
        break
      case 'host:window-pace':
        if (Number.isSafeInteger(message.windowId) && typeof message.paceMs === 'number') {
          withHost((h) => h.setWindowPace(message.windowId, message.paceMs))
        }
        break
      case 'host:live-activity-enabled':
        if (typeof message.enabled === 'boolean') {
          const { enabled } = message
          withHost((h) => h.setLiveActivityEnabled(enabled))
        }
        break
      case 'host:shutdown':
        perfMonitor.stop()
        if (!host) {
          send({ type: 'host:stopped' })
          process.exit(0)
        }
        withHost(async (h) => {
          await h.shutdown()
          // Lets host:stopped leave before the process ends.
          setImmediate(() => process.exit(0))
        })
        break
    }
  })

  return {
    connect: (port, device, events = null, windowId = null, early = false) => {
      if (!early) {
        if (!withHost((h) => h.connect(port, device, events, windowId))) port.close()
        return
      }
      const served = new EarlyPort(port)
      if (withCreatedHost((h) => h.connect(served, device, events, windowId))) {
        withHost(() => served.started())
      } else {
        port.close()
      }
    },
    connectPluginHost: (port) => {
      if (!withCreatedHost((h) => h.connectPluginHost(port))) port.close()
    },
  }
}
