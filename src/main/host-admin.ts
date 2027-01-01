// The host's parent answering its owner's devices beyond their sessions: the host's part of the
// settings and the host's actions in Settings, with the checks the window's calls have. Main and
// the daemon each hand it what they run, so it never imports Electron.

import type { ThemeComponentSource } from '@shared/theme-components/files'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { ComputerUseStatus } from '@shared/computer-use'
import type { AdminAnswer, HostToMain } from '@shared/host-control'
import type { RunningWork } from '@shared/ipc'
import type { Platform } from '@shared/platform'
import type { MarketKeyState } from '@shared/marketplace'
import { PortRequestError, type PortErrorCode } from '@shared/port-rpc'
import type { DeviceActivity } from '@shared/remote/activity'
import { MAX_MESSAGE } from '@shared/remote/channel'
import {
  DEVICE_ID,
  isDesktopPairingDevice,
  isDiscoveryApprovalDevice,
  isWebAdminDevice,
  normalizeDeviceName,
  type PairedDevice,
} from '@shared/remote/device'
import {
  parseReverseHost,
  type DiscoveryApprover,
  type DiscoveryRequestEvent,
  type ReverseGrant,
  type ReverseHost,
} from '@shared/remote/discovery'
import {
  assertRemoteSettingsPatchAllowed,
  hostSettingsPart,
  isHostAdminMethod,
  readOnlyHostKeys,
  splitSettingsPatch,
  type AccountAttachParams,
  type AccountAttachResult,
  type DeviceReport,
  type DiagnosticsStatus,
  type DiagnosticsStopRecordingResult,
  type HostAdminEvent,
  type HostAdminMethod,
  type HostAdminResult,
  type HostAttention,
  type HostInfo,
  type HostThemes,
  type JoinedDevice,
  type JoinedVia,
} from '@shared/remote/host-admin'
import { isAccountId } from '@shared/remote/protocol'
import { isPairingAttempt, type PairingState } from '@shared/remote/pairing'
import { parseReportRequest, type ReportRequest, type ReportSubmitResult } from '@shared/report'
import type { RemoteStatus } from '@shared/remote/status'
import {
  isConfigSyncDomainKey,
  type ConfigSyncBotTakeoverFallback,
  type ConfigSyncDomainKey,
  type ConfigSyncState,
  type ConfigSyncTakeoverBotResult,
} from '@shared/config-sync'
import { parseBotTakeoverFallback, parseTakeoverBotId } from './sync/ipc'
import {
  parseCleanableCategories,
  type CleanableStorageCategoryId,
  type StorageCleanResult,
  type StorageScanResult,
} from '@shared/storage-cleanup'
import type { HostInboxStatus } from '@shared/remote/inbox'
import type { DiscoveredLoopbackPort, UserForwardsStatus } from '@shared/remote/user-forwards'
import type { SettingsFile, SettingsPatch } from '@shared/settings'
import type {
  SharingConnectResult,
  SharingOpenResult,
  SharingResult,
  SharingStatus,
} from '@shared/sharing'
import type { ThemePackageResult } from '@shared/theme-package'
import type {
  ThemePackageExportMetadata,
  ThemeTweak,
  ThemeTweakAssetCategory,
  ThemeTweakAssetResult,
  ThemeTweakSaveInput,
  ThemeTweakSaveResult,
} from '@shared/theme-tweaks'
import {
  THEME_ID,
  THEME_PACKAGE_MAX_BYTES,
  themeSlug,
  type ThemeInstallResult,
  type ThemeMarketplaceInstallResult,
} from '@shared/themes'
import { isRetiredHarness } from '@shared/agents'
import { isHarnessId, type HarnessId } from '@shared/thread'
import type {
  SshAuditQuery,
  SshBatchImportOptions,
  SshBulkUpdatePatch,
  SshCredentialUpsertInput,
  SshImportCandidate,
  SshServerUpsertInput,
  SshTrustHostKeyEntry,
  SshVaultSnapshot,
} from '@shared/ssh-vault'
import {
  skipTarget,
  isReleaseHighlightLang,
  isReleaseHighlightTheme,
  isUpdateConfirmationAction,
  normalizeReleaseVersion,
  type ReleaseHighlightRequestOptions,
  type ReleaseNotes,
  type ReleaseNotesRange,
  type ReleaseNotesRangeRequestOptions,
  type ReleaseNotesRequestOptions,
  type UpdateConfirmationAction,
  type UpdateInitiator,
  type UpdateStatus,
} from '@shared/updates'
import { isDesktopAppBinary } from '../agent-host/desktop-app-binary'
import { isAbsolutePath } from '../agent-host/paths'
import type { AgentFolders } from './agent-folders'
import type { Avatars } from './avatars'
import { isExecutableFile, type ExecutableFileOptions } from './executable'
import { t } from './i18n'
import type { AgentStatus } from '@shared/agent-host'
import { createLogger } from './log'
import { MarketKeysError } from './market-keys'
import { RemoteStatusPace } from './remote-status-pace'
import { SshSecretsError } from './ssh-secrets'
import type { SettingsStore } from './settings'
import {
  assertSafeScratchSettingsOnDisk,
  mergeSettings,
  SettingsError,
  validateSettingsPatch,
} from './settings-schema'
import {
  parseAddOwnRelayInput,
  parseOwnRelayInput,
  parseRelayModeInput,
  parseRelayOrderInput,
  parseUpdateOwnRelayInput,
} from './own-relay'
import type {
  AddOwnRelayInput,
  OwnRelayCheck,
  OwnRelayInput,
  UpdateOwnRelayInput,
} from '@shared/remote/own-relay'
import { isOwnRelayId, type RelayRoutingMode } from '@shared/remote/relay'
import type { SshAuditLog } from './ssh-audit'
import { inspectLocalSshKeyFile } from './ssh-key-file'
import type { SshVault } from './ssh-vault'
import {
  checkThemeText,
  checkThemeZipBytes,
  zipThemePackageFiles,
  type ThemeReadResult,
  type ThemeRefreshOptions,
  type ThemeSelect,
} from './themes'

const log = createLogger('host-admin')

// Windows extended-length paths go up to 32,767 characters.
const PATH_CHARS = 32_767
const FILE_NAME_CHARS = 255
const AVATAR_URL_CHARS = 8_192

/** The largest PDF whose base64, with room for the answer around it, fits one channel message. */
export const PRINT_PDF_MAX_BYTES = Math.floor((MAX_MESSAGE - 64 * 1024) / 4) * 3

/** A call refused with the code its caller is answered, such as `invalid_params`. */
export class AdminError extends Error {
  constructor(
    readonly code: PortErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'AdminError'
  }
}

const invalid = (message: string): AdminError => new AdminError('invalid_params', message)

/** A paired device's id: untrusted input from a window or a device. */
export function deviceIdArg(value: unknown): string {
  if (typeof value !== 'string' || !DEVICE_ID.test(value)) throw invalid('Not a device id')
  return value
}

/** A device's name as the owner typed it, cleaned up as the remote host keeps it. */
export function deviceName(value: unknown): string {
  const name = normalizeDeviceName(value)
  if (!name) throw invalid(t('hostAdmin.deviceNeedsName'))
  return name
}

export function pairingCode(value: unknown): number {
  if (!Number.isSafeInteger(value)) throw invalid('A pairing code id must be an integer')
  return value as number
}

/** A program the host may run, as a dialog picked it or a device typed it; refused otherwise. */
export async function runnableProgram(
  file: string,
  platform: Platform,
  options?: ExecutableFileOptions,
): Promise<string> {
  if (!(await isExecutableFile(file, platform, options))) {
    throw invalid(t('hostAdmin.notProgram', { path: file }))
  }
  if (await isDesktopAppBinary(file, platform)) {
    throw invalid(t('hostAdmin.desktopAppProgram', { path: file }))
  }
  return file
}

/** The program the agent host found on PATH for a harness whose picked one is gone, if any. */
export function foundProgram(
  statuses: readonly Pick<AgentStatus, 'harnessId' | 'reason'>[],
  harnessId: HarnessId,
): string | null {
  const reason = statuses.find((status) => status.harnessId === harnessId)?.reason
  return (reason?.kind === 'cannot-run' && reason.missing?.found) || null
}

/** An absolute path on the host as a device typed it, normalized. */
function typedPath(value: unknown, key: string, platform: Platform): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > PATH_CHARS) {
    throw invalid(`${key} must be a path of 1 to ${PATH_CHARS} characters`)
  }
  if (value.includes('\0')) throw invalid(`${key} must not contain a NUL character`)
  if (!isAbsolutePath(value, platform)) throw invalid(`${key} must be an absolute path`)
  return (platform === 'win32' ? path.win32 : path.posix).resolve(value)
}

async function isDirectory(folder: string): Promise<boolean> {
  try {
    return (await stat(folder)).isDirectory()
  } catch {
    return false
  }
}

function fields(params: unknown): Record<string, unknown> {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw invalid('params must be an object')
  }
  return params as Record<string, unknown>
}

/** Remote access as the parent runs it, as Settings > Remote access uses it. */
export interface AdminRemote {
  /** Opens a code, voiding any other, whose progress `listener` hears; null while it is off. */
  pair(listener: (pairing: PairingState) => void): number | null
  closePairing(codeId: number): void
  answerPairing(codeId: number, add: boolean, name: string, attempt?: string): void
  /** The request of a device of the account that waits now, if any. */
  pendingDiscovery(): DiscoveryRequestEvent | null
  /** An answer to it from the paired device named `by`: true when it was the first and counted. */
  answerDiscovery(
    requestId: number,
    add: boolean,
    name: string,
    by: DiscoveryApprover,
  ): Promise<boolean>
  /**
   * Keeps the calling device's own host as a host of this computer's client; `unsupported` where
   * there is none, as under the daemon, and null when it could not be kept.
   */
  addReverseHost(host: ReverseHost): Promise<ReverseGrant | 'unsupported' | null>
  /** False when the device could not be renamed. */
  renameDevice(id: string, name: string): Promise<boolean>
  /** False when the device could not be removed. */
  removeDevice(id: string): Promise<boolean>
  activity(id: string): Promise<DeviceActivity[]>
  reset(): Promise<void>
  retryDirect(): void
  retryRelay(): void
  measureRelays(): Promise<void>
  /** Checks the owner's own relay and switches to it once it passed; the key is never answered. */
  useOwnRelay(input: OwnRelayInput): Promise<OwnRelayCheck>
  /** Adds a new verified self-hosted relay entry under its own ID. */
  addOwnRelay?(input: AddOwnRelayInput): Promise<OwnRelayCheck>
  /** Updates an existing self-hosted relay entry by ID. */
  updateOwnRelay?(input: UpdateOwnRelayInput): Promise<OwnRelayCheck>
  /** Removes a saved self-hosted relay entry and purges its key. */
  removeOwnRelay?(id: string): Promise<void>
  /** Updates the host relay slot priority order. */
  reorderRelays?(order: string[]): Promise<void>
  /** Updates the host relay routing mode (`'priority'` or `'auto'`). */
  setRelayMode?(mode: RelayRoutingMode): Promise<void>
}

/** Publishing artifacts, whose methods check their own arguments. */
export interface AdminSharing {
  status(): SharingStatus
  refresh(): Promise<SharingStatus>
  connect(token: unknown, accountId: unknown): Promise<SharingConnectResult>
  remove(): SharingStatus
  publish(
    id: unknown,
    version: unknown,
    target: unknown,
    access: unknown,
    code?: unknown,
  ): Promise<SharingResult>
  update(id: unknown, version: unknown): Promise<SharingResult>
  setAccess(id: unknown, access: unknown, code?: unknown): Promise<SharingResult>
  setCode(id: unknown, code: unknown): Promise<SharingResult>
  newCode(id: unknown): Promise<SharingResult>
  openLink(id: unknown): Promise<SharingOpenResult>
  visitors(id: unknown): Promise<number | null>
  unpublish(id: unknown): Promise<SharingResult>
  openPage(ref: unknown): Promise<SharingOpenResult>
  stopPage(ref: unknown): Promise<SharingResult>
  setAuto(enabled: unknown): SharingResult
}

/** The themes folder, as main's and the daemon's theme stores keep it. */
export interface AdminThemes {
  hostThemes(): HostThemes
  /** Refreshes the themes index; pass `{ force: true }` to bypass cached fingerprints. */
  refresh(options?: ThemeRefreshOptions): Promise<unknown>
  add(file: string, read: ThemeReadResult, select: ThemeSelect): Promise<ThemeInstallResult>
  replace(token: unknown): Promise<ThemeInstallResult>
  remove(id: unknown): Promise<void>
  fileOf(id: unknown): string
  installMarketplace(
    listingId: unknown,
    options: { update?: boolean; use?: boolean } | undefined,
    select: ThemeSelect,
  ): Promise<ThemeMarketplaceInstallResult>
  readPackageCss?(id: string): Promise<string | null>
  readComponents?(id: string): Promise<ThemeComponentSource[]>
  readTweakCss?(id: string): Promise<string>
  readPackageAssetBytes?(
    id: string,
    assetPath: string,
  ): Promise<{ bytes: Buffer; mimeType: string } | null>
  setTweak?(id: unknown, input: ThemeTweakSaveInput): Promise<ThemeTweakSaveResult>
  clearTweak?(id: unknown): Promise<unknown>
  addTweakAssetBytes?(
    id: unknown,
    category: ThemeTweakAssetCategory,
    fileName: string,
    data: Uint8Array,
  ): Promise<ThemeTweakAssetResult>
  removeTweakAsset?(id: unknown, assetPath: unknown): Promise<unknown>
  buildMergedPackage?(
    id: unknown,
    metadata: ThemePackageExportMetadata,
  ): Promise<ThemePackageResult>
}

export interface AdminUpdates {
  getStatus(): UpdateStatus
  /** Re-evaluates a pending `awaiting_confirmation` state against live busy work and expiry. */
  refreshConfirmation?(): Promise<UpdateStatus>
  runningWork?(): Promise<RunningWork>
  check(): Promise<UpdateStatus>
  download(initiator?: UpdateInitiator): Promise<void>
  startRemoteDownload?(initiator: UpdateInitiator): UpdateStatus
  cancel(by?: 'local' | 'remote'): UpdateStatus | void
  restart(initiator?: UpdateInitiator): UpdateStatus | void
  confirm?(
    requestId: string,
    action: UpdateConfirmationAction,
    initiator: UpdateInitiator,
  ): UpdateStatus
  revokeRemoteDevice?(deviceId: string): void
  dismiss(): void
  /** Skips a version on this computer, or with null stops skipping. */
  skip?(version: string | null): UpdateStatus
  releaseNotes?(version: unknown, options?: ReleaseNotesRequestOptions): Promise<ReleaseNotes>
  releaseNotesRange?(
    version: unknown,
    options?: ReleaseNotesRangeRequestOptions,
  ): Promise<ReleaseNotesRange>
  releaseNotesHighlight?(
    version: unknown,
    options: ReleaseHighlightRequestOptions,
  ): Promise<string | null>
}

/**
 * Host diagnostics exposed to paired devices: reading recording and debug state, starting and
 * stopping a reproduction recording, clearing detailed records while off, and restarting the app
 * normally. Turning debug mode on stays strictly local and is never part of this interface.
 */
export interface AdminDiagnostics {
  status(): DiagnosticsStatus
  startRecording?(): DiagnosticsStatus
  stopRecording?(): DiagnosticsStopRecordingResult
  startPerfRecording?(): DiagnosticsStatus
  stopPerfRecording?(): DiagnosticsStopRecordingResult
  clearVerbose?(): Promise<void>
  restartNormally?(): void
}

/** Lossless local storage scanning and safe cleanup exposed locally and to paired owner devices. */
export interface AdminStorage {
  scan(): Promise<StorageScanResult>
  clean(categories: readonly CleanableStorageCategoryId[]): Promise<StorageCleanResult>
}

export interface HostAdminDeps {
  settings: SettingsStore
  agentFolders: AgentFolders
  platform: Platform
  remote: AdminRemote
  remoteStatus(): RemoteStatus
  info(): Promise<HostInfo>
  /** Starts the agent or terminal host again after it failed, as Settings' Restart does. */
  restart(process: 'agent' | 'terminal'): void
  /** Null where the host publishes nothing, as under the daemon. */
  sharing: AdminSharing | null
  /** Null where Kettu is not updated from Settings, as under the daemon. */
  updates: AdminUpdates | null
  /** 查询当前宿主上受重启/更新影响的活跃会话、内置终端与服务 cgroup 后台进程。 */
  runningWork?: () => Promise<RunningWork>
  /** Read-only computer use status of this host; null where unavailable, as under the daemon. */
  computerStatus?: (() => Promise<ComputerUseStatus>) | null
  /** Whether this host supports Remote Desktop (false on headless daemons). Defaults to true when omitted. */
  remoteDesktopSupported?: boolean
  /** Host diagnostics actions and live status; null where unavailable. */
  diagnostics?: AdminDiagnostics | null
  /** Lossless local storage scan and safe cleanup; null where unavailable. */
  storage?: AdminStorage | null
  /** Optional per-device host update permission check beyond paired-owner membership. */
  canUpdateDevice?: (deviceId: string) => boolean
  themes: AdminThemes
  /** The Marketplace's keys, which check an untrusted patch themselves. */
  marketKeys: {
    set(patch: unknown): Promise<MarketKeyState>
    setAgentEnv(agentId: string, variable: string, value: string | null): Promise<void>
  }
  /** Host-local Managed SSH Servers vault; optional for hosts or tests without it. */
  sshVault?: SshVault | null
  /** Host-local Managed SSH audit log; optional for hosts or tests without it. */
  sshAudit?: SshAuditLog | null
  /** Fetches trusted GitHub/Gravatar avatar images as data URLs for web clients. */
  avatars?: Pick<Avatars, 'load'> | null
  /** Remote management of port forwards and discovered loopback ports; optional for older setups/tests. */
  forwards?: {
    status(): UserForwardsStatus
    disconnectAll(): UserForwardsStatus
    listPorts(): Promise<DiscoveredLoopbackPort[]>
  } | null
  /** Remote status of the host's streaming file inbox; optional for older setups/tests. */
  inbox?: {
    status(): Promise<HostInboxStatus>
  } | null
  /** Remote management of E2EE Cloud Sync; optional for setups without sync enabled. */
  sync?: {
    getState(): Promise<ConfigSyncState>
    syncNow(): Promise<ConfigSyncState>
    setEnabled(enabled: boolean): Promise<ConfigSyncState>
    setDomainEnabled(domain: ConfigSyncDomainKey, enabled: boolean): Promise<ConfigSyncState>
    setBotPersonasBackupOnly?(backupOnly: boolean): Promise<ConfigSyncState>
    takeoverBot?(
      botId: string,
      fallback?: ConfigSyncBotTakeoverFallback,
    ): Promise<ConfigSyncTakeoverBotResult>
    setAutoTrustKeyHandoff(enabled: boolean): Promise<ConfigSyncState>
    setRequireExecutableGate(enabled: boolean): Promise<ConfigSyncState>
    setBackend(backendId: string): Promise<ConfigSyncState>
    requestKeyHandoff(targetHostId?: string): Promise<ConfigSyncState>
  } | null
  /** An artifact version's preview as a data URL; null where the host cannot capture, as the daemon. */
  thumbnail: ((id: unknown, version: unknown, layout: unknown) => Promise<string | null>) | null
  partThumbnail?: ((id: unknown, version: unknown, part: unknown) => Promise<string | null>) | null
  /** A page as a PNG; the host's own windows render it, so the daemon has none. */
  png:
    ((id: unknown, version: unknown, page: unknown, size: unknown) => Promise<Buffer | null>) | null
  /** An artifact version's PDF; null where nothing renders artifacts. */
  printPdf?: ((id: unknown, version: unknown) => Promise<Buffer>) | null
  /** A problem report's bundle for an owner's device, built with the host's own logs. */
  report?: (request: ReportRequest) => Promise<DeviceReport>
  /** Submits a bundle `report` gave, with the host's own sign-in. */
  submitReport?: (ref: string) => Promise<ReportSubmitResult>
  /** 为未登录的 daemon 挂载代签发账号凭证；桌面端不提供此回调，直接返回 unsupported。 */
  attachAccount?: (params: AccountAttachParams) => Promise<AccountAttachResult>
  /** Remote access is always on, as under the daemon, so a device may not turn it off. */
  remoteAlwaysOn?: boolean
  /** Allows paired native desktop apps to open pairing codes for this headless daemon host. */
  remotePair?: boolean
  /**
   * Headless daemon capability: honors `settings.remote.webRemoteAdmin` so authenticated web
   * clients can manage relays, discoverability, and device pairing. Never enabled on desktop hosts.
   */
  allowWebRemoteAdmin?: boolean
  /** Kettu's cloud services have no switch on this host, as under the daemon, so they stay on. */
  cloudAlwaysOn?: boolean
  /** Tells every owner's device but `except`, or only `deviceId`. */
  send(event: HostAdminEvent, deviceId: string | null, except?: string): void
}

/** Answers the owner's devices and tells them what changes on the host. */
export class HostAdmin {
  /** Pairing code ids opened remotely, mapped to the owning paired desktop device id. */
  private readonly codes = new Map<number, string>()
  private sentSettings: string
  private readonly statusPace = new RemoteStatusPace((event, to) => this.deps.send(event, to))
  private sentDiagnostics: string | null = null
  private sentSync: string | null = null
  /** Paired devices currently connected, tracked so newly connected native clients catch pending discovery requests. */
  private online = new Set<string>()
  /** Themes a device's install showed, which its answer tells it to show. */
  private readonly shown = new Set<string>()
  private readonly showOnDevice: ThemeSelect = (id) => void this.shown.add(id)

  constructor(private readonly deps: HostAdminDeps) {
    this.sentSettings = JSON.stringify(this.part(deps.settings.get()))
  }

  /**
   * Runs a device's call as the remote host passed it, checked again here, answered with its
   * result or the error that refused it.
   */
  async answer(deviceId: unknown, method: unknown, params: unknown): Promise<AdminAnswer> {
    try {
      if (typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId)) {
        throw invalid('A call names no device')
      }
      if (typeof method !== 'string' || !isHostAdminMethod(method)) {
        throw new AdminError('unknown_method', `Unknown method "${String(method)}"`)
      }
      return { result: await this.run(deviceId, method, params) }
    } catch (error) {
      if (error instanceof AdminError) {
        return { error: { code: error.code, message: error.message } }
      }
      if (error instanceof PortRequestError) {
        return {
          error: {
            code: error.code,
            message: error.message,
            ...(error.log !== undefined ? { log: error.log } : {}),
            ...(error.data !== undefined ? { data: error.data } : {}),
          },
        }
      }
      if (error instanceof SettingsError) {
        return { error: { code: 'invalid_params', message: error.message } }
      }
      if (error instanceof MarketKeysError) {
        return { error: { code: error.code, message: error.message } }
      }
      if (error instanceof SshSecretsError) {
        return { error: { code: error.code, message: error.message } }
      }
      return { error: { code: 'internal', message: (error as Error)?.message ?? String(error) } }
    }
  }

  /** The settings changed: devices hear the host's part when it is not what they last heard. */
  settingsChanged(file: SettingsFile): void {
    // Revoke any open pairing code whose caller lost pairing authorization (e.g. webRemoteAdmin turned off).
    for (const [codeId, deviceId] of [...this.codes]) {
      if (this.canPairDevice(deviceId, file)) continue
      this.codes.delete(codeId)
      this.deps.remote.closePairing(codeId)
    }
    const part = this.part(file)
    const sent = JSON.stringify(part)
    if (sent === this.sentSettings) return
    this.sentSettings = sent
    this.deps.send({ type: 'settings.changed', settings: part }, null)
  }

  /** Pushes updated port-forward status to all connected owner devices. */
  forwardsChanged(status: UserForwardsStatus): void {
    this.deps.send({ type: 'forwards.changed', status }, null)
  }

  /** Pushes updated file inbox status to all connected owner devices. */
  inboxChanged(status: HostInboxStatus): void {
    this.deps.send({ type: 'inbox.changed', status }, null)
  }

  /**
   * Remote access changed: devices hear its status when it is not what they last heard, any open
   * pairing code whose device went offline is voided, and any native client that just came online
   * receives a pending discovery request immediately.
   */
  remoteChanged(status: RemoteStatus): void {
    const onlineSet = new Set(status.online)
    for (const [codeId, deviceId] of [...this.codes]) {
      if (onlineSet.has(deviceId)) continue
      this.codes.delete(codeId)
      this.deps.remote.closePairing(codeId)
    }
    const pending = this.deps.remote.pendingDiscovery()
    if (pending) {
      for (const deviceId of status.online) {
        if (this.online.has(deviceId)) continue
        const device = status.devices.find((entry) => entry.id === deviceId)
        if (isDiscoveryApprovalDevice(device)) {
          this.deps.send({ type: 'remote.discovery', event: pending }, deviceId)
        }
      }
    }
    const prevOnline = this.online
    this.online = onlineSet
    const updateStatus = this.deps.updates?.getStatus()
    const pendingConfirmation = updateStatus?.confirmation
    const updateOwner = pendingConfirmation?.initiator ?? updateStatus?.initiator ?? null
    if (
      updateOwner?.kind === 'remote' &&
      updateOwner.deviceId &&
      !this.hasUpdatePermission(updateOwner.deviceId, status)
    ) {
      this.deps.updates?.revokeRemoteDevice?.(updateOwner.deviceId)
    } else if (
      pendingConfirmation?.initiator.kind === 'remote' &&
      pendingConfirmation.initiator.deviceId &&
      (!onlineSet.has(pendingConfirmation.initiator.deviceId) ||
        prevOnline.has(pendingConfirmation.initiator.deviceId) !==
          onlineSet.has(pendingConfirmation.initiator.deviceId))
    ) {
      void this.deps.updates?.refreshConfirmation?.()
    }
    // A device that connected since may lack the sync state, so its next report goes out again.
    if (this.statusPace.changed(status)) this.sentSync = null
  }

  /**
   * A same-account discovery request started, updated, or closed: deliver it to currently online
   * paired native mobile and desktop clients (`ios`, `android`, `harmonyos`, `desktop`). Web
   * browsers and headless daemons never receive discovery approval prompts.
   */
  discoveryChanged(event: DiscoveryRequestEvent): void {
    const status = this.deps.remoteStatus()
    const onlineSet = new Set(status.online)
    for (const device of status.devices) {
      if (!onlineSet.has(device.id)) continue
      if (!isDiscoveryApprovalDevice(device)) continue
      this.deps.send({ type: 'remote.discovery', event }, device.id)
    }
  }

  /** A device joined: every other device hears it. */
  deviceJoined(device: JoinedDevice, via: JoinedVia): void {
    this.deps.send({ type: 'remote.deviceJoined', device, via }, null, device.id)
  }

  sharingChanged(status: SharingStatus): void {
    this.deps.send({ type: 'sharing.changed', status }, null)
  }

  updatesChanged(status: UpdateStatus): void {
    this.deps.send({ type: 'updates.changed', status }, null)
  }

  /** Diagnostics changed (recording or debug ports): devices hear it when it differs from last sent. */
  diagnosticsChanged(status: DiagnosticsStatus): void {
    const sent = JSON.stringify(status)
    if (sent === this.sentDiagnostics) return
    this.sentDiagnostics = sent
    this.deps.send({ type: 'diagnostics.changed', status }, null)
  }

  themesChanged(themes: HostThemes): void {
    this.deps.send({ type: 'themes.changed', themes }, null)
  }

  /** Managed SSH vault changed: pushes updated safe snapshot (zero secrets) to paired devices. */
  sshVaultChanged(snapshot: SshVaultSnapshot): void {
    this.deps.send({ type: 'sshVault.changed', snapshot }, null)
  }

  /** Reads the themes again, as when plugins bring or take away their own. */
  refreshThemes(): void {
    void this.deps.themes.refresh({ rescan: true }).catch((error: unknown) => {
      log.error('Could not read the themes plugins bring', error)
    })
  }

  /** What needs the user, which the devices notify about as the host's own window does. */
  attention(message: Extract<HostToMain, { type: 'host:attention' }>): void {
    const { title, body } = message
    let attention: HostAttention
    if (message.kind === 'routine-paused') {
      attention = { kind: message.kind, agentId: message.agentId, title, body }
    } else if (message.kind === 'plan-limit') {
      const { agentId, level, key, usedPercent, sessionId } = message
      attention = {
        kind: message.kind,
        agentId,
        level,
        key,
        usedPercent,
        title,
        body,
        ...(sessionId ? { sessionId } : {}),
      }
    } else if ('taskId' in message) {
      attention = { kind: message.kind, taskId: message.taskId, title, body }
    } else {
      attention = {
        kind: message.kind,
        sessionId: message.sessionId,
        title,
        body,
        ...(message.parts ? { parts: message.parts } : {}),
        ...(message.agentId !== undefined ? { agentId: message.agentId } : {}),
        ...(message.changedFiles !== undefined ? { changedFiles: message.changedFiles } : {}),
        ...(message.backgroundTasks !== undefined
          ? { backgroundTasks: message.backgroundTasks }
          : {}),
        ...(message.allowOnce ? { allowOnce: message.allowOnce } : {}),
        ...(message.reminder ? { reminder: message.reminder, soundScenario: 'approval' } : {}),
        ...(message.inboxItemId ? { inboxItemId: message.inboxItemId } : {}),
      }
    }
    this.deps.send({ type: 'attention', attention }, null)
  }

  /** An install's answer, telling the device to show the theme when its install showed it. */
  private answered<R extends { status: string; id?: string }>(
    result: R,
  ): R | (R & { show: boolean }) {
    if (result.status !== 'installed' || result.id === undefined) return result
    return { ...result, show: this.shown.delete(result.id) }
  }

  private hostPart(): HostAdminResult<'settings.get'> {
    return this.part(this.deps.settings.get())
  }

  private part(file: SettingsFile): HostAdminResult<'settings.get'> {
    const part = hostSettingsPart(file)
    // The file keeps the desktop app's default, which a host that always serves never reads.
    if (this.deps.remoteAlwaysOn) part.remote.enabled = true
    if (!this.deps.allowWebRemoteAdmin) part.remote.webRemoteAdmin = false
    if (this.deps.cloudAlwaysOn) part.cloud = { enabled: true, marketplaceCatalog: false }
    if (!this.deps.computerStatus) delete part.computerUse
    if (this.deps.remoteDesktopSupported === false) delete part.remoteDesktop
    return part
  }

  /** The paired device record for `deviceId`, if currently paired on this host. */
  private deviceOf(deviceId: string): PairedDevice | undefined {
    return this.deps.remoteStatus().devices.find((entry) => entry.id === deviceId)
  }

  /**
   * Remote access as `deviceId` reads it: the device sessions, which say where each of the
   * owner's devices connects from, go only to a device paired with this host.
   */
  private remoteStatusFor(deviceId: string): RemoteStatus {
    const status = this.deps.remoteStatus()
    if (status.sessions === undefined) return status
    if (status.devices.some((entry) => entry.id === deviceId)) return status
    const hidden: RemoteStatus = { ...status }
    delete hidden.sessions
    return hidden
  }

  /** Whether headless web remote administration is both supported by this host and enabled. */
  private isWebRemoteAdminEnabled(file: SettingsFile = this.deps.settings.get()): boolean {
    return this.deps.allowWebRemoteAdmin === true && file.remote.webRemoteAdmin === true
  }

  /** Whether `deviceId` is an authenticated web client currently authorized to manage this host. */
  private canWebAdminDevice(deviceId: string, file?: SettingsFile): boolean {
    return this.isWebRemoteAdminEnabled(file) && isWebAdminDevice(this.deviceOf(deviceId))
  }

  /** Whether `deviceId` is a paired native client allowed to approve discovery requests. */
  private canApproveDiscovery(deviceId: string): boolean {
    return isDiscoveryApprovalDevice(this.deviceOf(deviceId))
  }

  /** Whether `deviceId` may open pairing codes on this daemon (paired desktop, or authorized web). */
  private canPairDevice(deviceId: string, file?: SettingsFile): boolean {
    if (this.deps.remotePair !== true) return false
    const device = this.deviceOf(deviceId)
    return (
      isDesktopPairingDevice(device) ||
      (this.isWebRemoteAdminEnabled(file) && isWebAdminDevice(device))
    )
  }

  /** The pairing code id if `deviceId` opened it, otherwise null. */
  private ownCode(deviceId: string, value: unknown): number | null {
    const codeId = pairingCode(value)
    return this.codes.get(codeId) === deviceId ? codeId : null
  }

  /** A paired device's name, for where an answer came from. */
  private deviceNamed(deviceId: string): string {
    return this.deviceOf(deviceId)?.name ?? deviceId.slice(0, 8)
  }

  private sharing(): AdminSharing {
    if (!this.deps.sharing) throw new AdminError('unavailable', t('hostAdmin.noPublish'))
    return this.deps.sharing
  }

  private updates(): AdminUpdates {
    if (!this.deps.updates) {
      throw new AdminError('unavailable', t('hostAdmin.noUpdates'))
    }
    return this.deps.updates
  }

  /** Whether `deviceId` is still an authorized paired device permitted to control host updates. */
  private hasUpdatePermission(
    deviceId: string,
    status: RemoteStatus = this.deps.remoteStatus(),
  ): boolean {
    if (!this.deps.updates) return false
    if (status.state === 'off') return false
    if (!status.devices.some((entry) => entry.id === deviceId)) return false
    if (this.deps.canUpdateDevice && !this.deps.canUpdateDevice(deviceId)) return false
    return true
  }

  private requireUpdatePermission(deviceId: string): AdminUpdates {
    const updates = this.updates()
    if (updates.getStatus().state.kind === 'off') {
      throw new AdminError('unavailable', t('hostAdmin.noUpdates'))
    }
    if (!this.hasUpdatePermission(deviceId)) {
      throw new AdminError('forbidden', t('hostAdmin.updateNotAllowed'))
    }
    return updates
  }

  private remoteUpdateInitiator(deviceId: string): UpdateInitiator {
    return {
      kind: 'remote',
      deviceId,
      deviceName: this.deviceNamed(deviceId),
    }
  }

  private async run(deviceId: string, method: HostAdminMethod, params: unknown): Promise<unknown> {
    const { settings, agentFolders, platform, remote } = this.deps
    const isSettingsWrite =
      (method.startsWith('settings.') && method !== 'settings.get') ||
      method === 'remote.useOwnRelay' ||
      method === 'remote.addOwnRelay' ||
      method === 'remote.updateOwnRelay' ||
      method === 'remote.removeOwnRelay' ||
      method === 'remote.reorderRelays' ||
      method === 'remote.setRelayMode'
    if (isSettingsWrite && (settings.unread || settings.cannotSaveReason)) {
      throw new AdminError(
        'unavailable',
        settings.unread ? t('hostAdmin.settingsUnread') : settings.cannotSaveReason!,
      )
    }
    switch (method) {
      case 'settings.get':
        return this.hostPart()
      case 'settings.update': {
        const { patch } = fields(params)
        const record = fields(patch)
        const webRemoteAdmin = this.canWebAdminDevice(deviceId)
        const readOnly = readOnlyHostKeys(record, { webRemoteAdmin })
        if (readOnly.length > 0) {
          throw invalid(`Only the host itself can change these settings: ${readOnly.join(', ')}`)
        }
        const { client } = splitSettingsPatch(record as SettingsPatch, { webRemoteAdmin })
        if (client) {
          const keys = Object.keys(client).join(', ')
          throw invalid(`A device keeps these settings itself, not the host: ${keys}`)
        }
        if (this.deps.remoteAlwaysOn && (record as SettingsPatch).remote?.enabled === false) {
          throw invalid(t('hostAdmin.remoteAlwaysOn'))
        }
        // Headless daemons have no desktop session and do not accept remote computerUse writes.
        if (!this.deps.computerStatus && (record as SettingsPatch).computerUse !== undefined) {
          throw invalid('Computer use is not supported on this host')
        }
        if (
          this.deps.remoteDesktopSupported === false &&
          (record as SettingsPatch).remoteDesktop !== undefined
        ) {
          throw invalid('Remote desktop is not supported on this host')
        }
        assertRemoteSettingsPatchAllowed(settings.get(), record)
        const validated = validateSettingsPatch(record)
        const merged = mergeSettings(settings.get(), validated)
        await assertSafeScratchSettingsOnDisk(merged, validated, {
          userDataPath: settings.dataPath,
        })
        settings.update(record)
        return this.hostPart()
      }
      case 'settings.addAgent': {
        const { harnessId, name, folder, sharedConfig } = fields(params)
        const opts = sharedConfig === undefined ? undefined : { sharedConfig }
        if (folder === null) return agentFolders.add(harnessId, name, null, opts)
        const typed = typedPath(folder, 'folder', platform)
        if (!(await isDirectory(typed))) throw invalid(t('hostAdmin.notFolder', { path: typed }))
        // As the dialog's folder is, once the host has checked it.
        agentFolders.remember(typed)
        return agentFolders.add(harnessId, name, typed, opts)
      }
      case 'settings.renameAgent': {
        const { agentId, name } = fields(params)
        agentFolders.rename(agentId, name)
        return null
      }
      case 'settings.setAgentColor': {
        const { agentId, color } = fields(params)
        settings.colorAgent(agentId, color)
        return null
      }
      case 'settings.setAgentSharedConfig': {
        const { agentId, sharedConfig } = fields(params)
        await agentFolders.setSharedConfig(agentId, sharedConfig)
        return null
      }
      case 'settings.removeAgent': {
        const { agentId, trash, permanent } = fields(params)
        await agentFolders.remove(
          agentId,
          trash,
          permanent === undefined ? undefined : { permanent },
        )
        return null
      }
      case 'settings.setAgentBinary': {
        const { harnessId, path: file } = fields(params)
        if (!isHarnessId(harnessId) || isRetiredHarness(harnessId))
          throw invalid(`Unknown harness "${String(harnessId)}"`)
        const program = await runnableProgram(typedPath(file, 'path', platform), platform, {
          allowNodeScripts: true,
        })
        settings.setAgentBinary(harnessId, program)
        return this.hostPart()
      }
      case 'settings.setShellPath': {
        const { path: file } = fields(params)
        settings.setShellPath(await runnableProgram(typedPath(file, 'path', platform), platform))
        return this.hostPart()
      }
      case 'marketplace.setKeys':
        return this.deps.marketKeys.set(fields(params).patch)
      case 'marketplace.setAgentEnv': {
        const { agentId, variable, value } = fields(params)
        if (
          typeof agentId !== 'string' ||
          typeof variable !== 'string' ||
          (value !== null && typeof value !== 'string')
        ) {
          throw invalid('The agent environment key request is invalid')
        }
        return this.deps.marketKeys.setAgentEnv(agentId, variable, value)
      }
      case 'remote.status':
        this.statusPace.read(deviceId)
        return this.remoteStatusFor(deviceId)
      case 'remote.pair': {
        if (!this.canPairDevice(deviceId)) {
          throw new AdminError('forbidden', t('hostAdmin.pairHostOnly'))
        }
        let codeId: number | null = null
        const early: PairingState[] = []
        const forward = (id: number, pairing: PairingState): void => {
          if (pairing.state === 'added' || pairing.state === 'void') this.codes.delete(id)
          this.deps.send({ type: 'remote.pairing', event: { codeId: id, pairing } }, deviceId)
        }
        codeId = remote.pair((pairing) => {
          if (codeId === null) {
            early.push(pairing)
            return
          }
          forward(codeId, pairing)
        })
        if (codeId !== null) {
          this.codes.set(codeId, deviceId)
          for (const pairing of early) forward(codeId, pairing)
        }
        return codeId
      }
      case 'remote.closePairing': {
        if (!this.canPairDevice(deviceId)) {
          throw new AdminError('forbidden', t('hostAdmin.pairHostOnly'))
        }
        const owned = this.ownCode(deviceId, fields(params).codeId)
        if (owned !== null) {
          this.codes.delete(owned)
          remote.closePairing(owned)
        }
        return null
      }
      case 'remote.answerPairing': {
        if (!this.canPairDevice(deviceId)) {
          throw new AdminError('forbidden', t('hostAdmin.pairHostOnly'))
        }
        const { codeId, add, name, attempt } = fields(params)
        if (typeof add !== 'boolean') throw invalid('"add" must be a boolean')
        if (attempt !== undefined && !isPairingAttempt(attempt)) {
          throw invalid('"attempt" must be a valid pairing attempt id')
        }
        const owned = this.ownCode(deviceId, codeId)
        if (owned !== null) remote.answerPairing(owned, add, add ? deviceName(name) : '', attempt)
        return null
      }
      case 'remote.pendingDiscovery':
        return this.canApproveDiscovery(deviceId) ? remote.pendingDiscovery() : null
      case 'remote.answerDiscovery': {
        if (!this.canApproveDiscovery(deviceId)) {
          throw new AdminError('forbidden', t('hostAdmin.discoveryHostOnly'))
        }
        const { requestId, add, name } = fields(params)
        if (typeof add !== 'boolean') throw invalid('"add" must be a boolean')
        const by = { id: deviceId, name: this.deviceNamed(deviceId) }
        const counted = await remote.answerDiscovery(
          pairingCode(requestId),
          add,
          add ? deviceName(name) : '',
          by,
        )
        return counted ? null : 'gone'
      }
      case 'remote.addReverseHost': {
        const host = parseReverseHost(params)
        if (!host) throw invalid("params must be the calling computer's own host")
        const grant = await remote.addReverseHost(host)
        if (grant === null) throw new AdminError('unavailable', t('hostAdmin.noReverseHost'))
        return grant
      }
      case 'remote.renameDevice': {
        const { id, name } = fields(params)
        return (await remote.renameDevice(deviceIdArg(id), deviceName(name))) ? null : 'not_renamed'
      }
      case 'remote.removeDevice': {
        const targetId = deviceIdArg(fields(params).id)
        if (targetId !== deviceId) {
          throw new AdminError('forbidden', t('hostAdmin.removeOtherDeviceHostOnly'))
        }
        return (await remote.removeDevice(targetId)) ? null : 'not_removed'
      }
      case 'remote.disconnectDevice':
        throw new AdminError('forbidden', t('hostAdmin.disconnectHostOnly'))
      case 'remote.activity':
        return remote.activity(deviceIdArg(fields(params).id))
      case 'remote.reset':
        throw new AdminError('forbidden', t('hostAdmin.resetHostOnly'))
      case 'remote.retryDirect':
        remote.retryDirect()
        return null
      case 'remote.retryRelay':
        remote.retryRelay()
        return null
      case 'remote.measureRelays':
        this.statusPace.read(deviceId)
        await remote.measureRelays()
        return null
      case 'remote.useOwnRelay': {
        if (!this.canWebAdminDevice(deviceId)) {
          throw new AdminError('forbidden', t('hostAdmin.ownRelayHostOnly'))
        }
        const input = parseOwnRelayInput(params)
        if (!input) {
          throw invalid('Own relay input must specify a relay URL and optional key or pin')
        }
        return remote.useOwnRelay(input)
      }
      case 'remote.addOwnRelay': {
        if (!this.canWebAdminDevice(deviceId)) {
          throw new AdminError('forbidden', t('hostAdmin.ownRelayHostOnly'))
        }
        if (!remote.addOwnRelay) {
          throw new AdminError('unavailable', 'Multi-relay management is unavailable on this host')
        }
        const input = parseAddOwnRelayInput(params)
        if (!input) {
          throw invalid('Add own relay input must specify a relay URL and valid key/pin/name')
        }
        return remote.addOwnRelay(input)
      }
      case 'remote.updateOwnRelay': {
        if (!this.canWebAdminDevice(deviceId)) {
          throw new AdminError('forbidden', t('hostAdmin.ownRelayHostOnly'))
        }
        if (!remote.updateOwnRelay) {
          throw new AdminError('unavailable', 'Multi-relay management is unavailable on this host')
        }
        const input = parseUpdateOwnRelayInput(params)
        if (!input) {
          throw invalid('Update own relay input must specify a valid own relay id and fields')
        }
        return remote.updateOwnRelay(input)
      }
      case 'remote.removeOwnRelay': {
        if (!this.canWebAdminDevice(deviceId)) {
          throw new AdminError('forbidden', t('hostAdmin.ownRelayHostOnly'))
        }
        if (!remote.removeOwnRelay) {
          throw new AdminError('unavailable', 'Multi-relay management is unavailable on this host')
        }
        const id = fields(params).id
        if (!isOwnRelayId(id)) throw invalid('"id" must be a valid own relay identifier')
        await remote.removeOwnRelay(id)
        return null
      }
      case 'remote.reorderRelays': {
        if (!this.canWebAdminDevice(deviceId)) {
          throw new AdminError('forbidden', t('hostAdmin.ownRelayHostOnly'))
        }
        if (!remote.reorderRelays) {
          throw new AdminError('unavailable', 'Multi-relay management is unavailable on this host')
        }
        const order = parseRelayOrderInput(fields(params).order)
        if (!order) throw invalid('"order" must be an array of relay slot identifiers')
        await remote.reorderRelays(order)
        return null
      }
      case 'remote.setRelayMode': {
        if (!this.canWebAdminDevice(deviceId)) {
          throw new AdminError('forbidden', t('hostAdmin.ownRelayHostOnly'))
        }
        if (!remote.setRelayMode) {
          throw new AdminError('unavailable', 'Multi-relay management is unavailable on this host')
        }
        const mode = parseRelayModeInput(fields(params).mode)
        if (!mode) throw invalid('"mode" must be "priority" or "auto"')
        await remote.setRelayMode(mode)
        return null
      }
      case 'host.info':
        return this.deps.info()
      case 'host.restart': {
        const target = fields(params).process
        if (target !== 'agent' && target !== 'terminal') {
          throw invalid('"process" must be agent or terminal')
        }
        this.deps.restart(target)
        return null
      }
      case 'sharing.status':
        return this.sharing().status()
      case 'sharing.refresh':
        return this.sharing().refresh()
      case 'sharing.connect': {
        const { token, accountId } = fields(params)
        return this.sharing().connect(token, accountId)
      }
      case 'sharing.remove':
        return this.sharing().remove()
      case 'sharing.publish': {
        const { id, version, target, access, code } = fields(params)
        return this.sharing().publish(id, version, target, access, code)
      }
      case 'sharing.update': {
        const { id, version } = fields(params)
        return this.sharing().update(id, version)
      }
      case 'sharing.setAccess': {
        const { id, access, code } = fields(params)
        return this.sharing().setAccess(id, access, code)
      }
      case 'sharing.setCode': {
        const { id, code } = fields(params)
        return this.sharing().setCode(id, code)
      }
      case 'sharing.newCode':
        return this.sharing().newCode(fields(params).id)
      case 'sharing.openLink':
        return this.sharing().openLink(fields(params).id)
      case 'sharing.visitors':
        return this.sharing().visitors(fields(params).id)
      case 'sharing.unpublish':
        return this.sharing().unpublish(fields(params).id)
      case 'sharing.openPage':
        return this.sharing().openPage(fields(params).ref)
      case 'sharing.stopPage':
        return this.sharing().stopPage(fields(params).ref)
      case 'sharing.setAuto':
        return this.sharing().setAuto(fields(params).enabled)
      case 'updates.status': {
        const updates = this.updates()
        if (updates.getStatus().phase === 'awaiting_confirmation' && updates.refreshConfirmation) {
          return updates.refreshConfirmation()
        }
        return updates.getStatus()
      }
      case 'updates.runningWork': {
        if (this.deps.runningWork) return this.deps.runningWork()
        if (this.deps.updates?.runningWork) return this.deps.updates.runningWork()
        throw new AdminError('unavailable', t('hostAdmin.noUpdates'))
      }
      case 'updates.check':
        return this.updates().check()
      case 'updates.download': {
        const updates = this.requireUpdatePermission(deviceId)
        if (updates.getStatus().phase === 'awaiting_confirmation' && updates.refreshConfirmation) {
          await updates.refreshConfirmation()
        }
        const initiator = this.remoteUpdateInitiator(deviceId)
        if (updates.startRemoteDownload) {
          return updates.startRemoteDownload(initiator)
        }
        const download = updates.download(initiator)
        download.catch(() => {})
        return updates.getStatus()
      }
      case 'updates.cancel': {
        const updates = this.requireUpdatePermission(deviceId)
        let status = updates.getStatus()
        if (
          status.confirmation &&
          (status.confirmation.initiator.kind !== 'remote' ||
            status.confirmation.initiator.deviceId !== deviceId) &&
          updates.refreshConfirmation
        ) {
          status = await updates.refreshConfirmation()
        }
        if (status.confirmation) {
          if (
            status.confirmation.initiator.kind !== 'remote' ||
            status.confirmation.initiator.deviceId !== deviceId
          ) {
            log.warn(
              `Rejected updates.cancel from ${deviceId}: confirmation belongs to ${status.confirmation.initiator.deviceId ?? status.confirmation.initiator.kind}`,
            )
            throw new AdminError('forbidden', t('hostAdmin.updateConfirmationWrongCaller'))
          }
        } else if (
          status.restartWhenIdle &&
          status.initiator?.kind === 'remote' &&
          status.initiator.deviceId !== deviceId
        ) {
          log.warn(
            `Rejected updates.cancel from ${deviceId}: idle restart belongs to ${status.initiator.deviceId ?? status.initiator.kind}`,
          )
          throw new AdminError('forbidden', t('hostAdmin.updateConfirmationWrongCaller'))
        }
        return updates.cancel('remote') ?? updates.getStatus()
      }
      case 'updates.restart': {
        const updates = this.requireUpdatePermission(deviceId)
        if (updates.getStatus().phase === 'awaiting_confirmation' && updates.refreshConfirmation) {
          await updates.refreshConfirmation()
        }
        const initiator = this.remoteUpdateInitiator(deviceId)
        return updates.restart(initiator) ?? updates.getStatus()
      }
      case 'updates.confirm': {
        const { requestId, action } = fields(params)
        if (
          typeof requestId !== 'string' ||
          requestId.trim().length === 0 ||
          requestId.length > 128
        ) {
          throw invalid('"requestId" must be a non-empty string')
        }
        if (!isUpdateConfirmationAction(action)) {
          throw invalid('"action" must be "now", "whenIdle", or "cancel"')
        }
        const updates = this.requireUpdatePermission(deviceId)
        let status = updates.getStatus()
        let confirmation = status.confirmation
        if (
          confirmation &&
          (confirmation.requestId !== requestId ||
            confirmation.initiator.kind !== 'remote' ||
            confirmation.initiator.deviceId !== deviceId) &&
          updates.refreshConfirmation
        ) {
          status = await updates.refreshConfirmation()
          confirmation = status.confirmation
        }
        if (!confirmation || confirmation.requestId !== requestId) {
          log.warn(
            `Rejected updates.confirm from ${deviceId} (conflict): requestId=${requestId}, active=${confirmation?.requestId ?? 'none'}, phase=${status.phase ?? status.state.kind}`,
          )
          throw new AdminError('conflict', t('hostAdmin.updateConfirmationStale'))
        }
        if (
          confirmation.initiator.kind !== 'remote' ||
          confirmation.initiator.deviceId !== deviceId
        ) {
          log.warn(
            `Rejected updates.confirm from ${deviceId} (forbidden): requestId=${requestId}, owner=${confirmation.initiator.deviceId ?? confirmation.initiator.kind}`,
          )
          throw new AdminError('forbidden', t('hostAdmin.updateConfirmationWrongCaller'))
        }
        if (!confirmation.choices.includes(action)) {
          log.warn(
            `Rejected updates.confirm from ${deviceId} (invalid_params): requestId=${requestId}, action=${action}, allowed=${confirmation.choices.join(',')}`,
          )
          throw invalid(`Action "${action}" is not allowed for this update request`)
        }
        if (!updates.confirm) {
          throw new AdminError('unavailable', t('hostAdmin.noUpdates'))
        }
        return updates.confirm(requestId, action, this.remoteUpdateInitiator(deviceId))
      }
      case 'updates.dismiss':
        this.updates().dismiss()
        return null
      case 'updates.skip': {
        const { version } = fields(params)
        const updates = this.requireUpdatePermission(deviceId)
        const target = version === null ? null : skipTarget(version, updates.getStatus().current)
        if (version !== null && !target) {
          throw invalid('"version" must be null or a release version newer than the running one')
        }
        if (!updates.skip) throw new AdminError('unavailable', t('hostAdmin.noUpdates'))
        return updates.skip(target)
      }
      case 'updates.releaseNotes': {
        const record = fields(params)
        const version = normalizeReleaseVersion(record.version)
        if (!version) throw invalid('"version" must be a valid release version')
        if (record.revalidate !== undefined && typeof record.revalidate !== 'boolean') {
          throw invalid('"revalidate" must be a boolean')
        }
        const updates = this.updates()
        if (!updates.releaseNotes) {
          throw new AdminError('unavailable', t('hostAdmin.noUpdates'))
        }
        return updates.releaseNotes(version, record.revalidate ? { revalidate: true } : undefined)
      }
      case 'updates.releaseNotesRange': {
        const record = fields(params)
        const version = normalizeReleaseVersion(record.version)
        if (!version) throw invalid('"version" must be a valid release version')
        let fromVersion: string | null | undefined
        if (record.fromVersion !== undefined && record.fromVersion !== null) {
          const normalizedFrom = normalizeReleaseVersion(record.fromVersion)
          if (!normalizedFrom) throw invalid('"fromVersion" must be a valid release version')
          fromVersion = normalizedFrom
        } else if (record.fromVersion === null) {
          fromVersion = null
        }
        if (record.revalidate !== undefined && typeof record.revalidate !== 'boolean') {
          throw invalid('"revalidate" must be a boolean')
        }
        if (
          record.limit !== undefined &&
          (typeof record.limit !== 'number' || !Number.isFinite(record.limit) || record.limit <= 0)
        ) {
          throw invalid('"limit" must be a positive number')
        }
        const updates = this.updates()
        if (updates.releaseNotesRange) {
          return updates.releaseNotesRange(version, {
            ...(fromVersion !== undefined ? { fromVersion } : {}),
            ...(record.revalidate ? { revalidate: true } : {}),
            ...(record.limit !== undefined ? { limit: record.limit } : {}),
          })
        }
        if (!updates.releaseNotes) {
          throw new AdminError('unavailable', t('hostAdmin.noUpdates'))
        }
        const single = await updates.releaseNotes(
          version,
          record.revalidate ? { revalidate: true } : undefined,
        )
        return {
          fromVersion: fromVersion ?? null,
          toVersion: version,
          releases: [single],
          ...(fromVersion ? { partial: true } : {}),
        }
      }
      case 'updates.releaseNotesHighlight': {
        const record = fields(params)
        const version = normalizeReleaseVersion(record.version)
        if (!version) throw invalid('"version" must be a valid release version')
        if (!isReleaseHighlightLang(record.lang)) {
          throw invalid('"lang" must be "zh" or "en"')
        }
        if (!isReleaseHighlightTheme(record.theme)) {
          throw invalid('"theme" must be "light" or "dark"')
        }
        if (record.revalidate !== undefined && typeof record.revalidate !== 'boolean') {
          throw invalid('"revalidate" must be a boolean')
        }
        const updates = this.updates()
        if (!updates.releaseNotesHighlight) return null
        return updates.releaseNotesHighlight(version, {
          lang: record.lang,
          theme: record.theme,
          ...(record.revalidate ? { revalidate: true } : {}),
        })
      }
      case 'computer.status': {
        if (!this.deps.computerStatus) {
          throw new AdminError('unavailable', t('hostAdmin.noComputerUse'))
        }
        return this.deps.computerStatus()
      }
      case 'diagnostics.status': {
        if (!this.deps.diagnostics) {
          throw new AdminError('unavailable', t('hostAdmin.noDiagnostics'))
        }
        return this.deps.diagnostics.status()
      }
      case 'diagnostics.startRecording': {
        if (!this.deps.diagnostics?.startRecording) {
          throw new AdminError('unavailable', t('hostAdmin.noRecording'))
        }
        return this.deps.diagnostics.startRecording()
      }
      case 'diagnostics.stopRecording': {
        if (!this.deps.diagnostics?.stopRecording) {
          throw new AdminError('unavailable', t('hostAdmin.noRecording'))
        }
        return this.deps.diagnostics.stopRecording()
      }
      case 'diagnostics.startPerfRecording': {
        if (!this.deps.diagnostics?.startPerfRecording) {
          throw new AdminError('unavailable', t('hostAdmin.noPerfRecording'))
        }
        return this.deps.diagnostics.startPerfRecording()
      }
      case 'diagnostics.stopPerfRecording': {
        if (!this.deps.diagnostics?.stopPerfRecording) {
          throw new AdminError('unavailable', t('hostAdmin.noPerfRecording'))
        }
        return this.deps.diagnostics.stopPerfRecording()
      }
      case 'diagnostics.clearVerbose': {
        if (!this.deps.diagnostics?.clearVerbose) {
          throw new AdminError('unavailable', t('hostAdmin.noDiagnostics'))
        }
        const until = settings.get().diagnostics.verboseUntil
        if (until !== null && until > Date.now()) {
          throw invalid(t('hostAdmin.verboseStillOn'))
        }
        await this.deps.diagnostics.clearVerbose()
        return null
      }
      case 'diagnostics.restartNormally': {
        if (params !== undefined && params !== null) {
          throw invalid('diagnostics.restartNormally takes no parameters')
        }
        if (!this.deps.diagnostics?.restartNormally) {
          throw new AdminError('unavailable', t('hostAdmin.noRestartNormally'))
        }
        this.deps.diagnostics.restartNormally()
        return null
      }
      case 'themes.get': {
        const force =
          params !== undefined &&
          params !== null &&
          typeof params === 'object' &&
          !Array.isArray(params) &&
          (params as { force?: unknown }).force === true
        await this.deps.themes.refresh(force ? { force: true } : undefined)
        return this.deps.themes.hostThemes()
      }
      case 'themes.add': {
        const { file, text, zipBase64 } = fields(params)
        if (
          typeof file !== 'string' ||
          file.length === 0 ||
          file.length > FILE_NAME_CHARS ||
          file.includes('\0')
        ) {
          throw invalid(`"file" must be a name of 1 to ${FILE_NAME_CHARS} characters`)
        }
        let read: ThemeReadResult
        if (typeof zipBase64 === 'string') {
          const estimated = Math.floor((zipBase64.length * 3) / 4)
          if (estimated > THEME_PACKAGE_MAX_BYTES + 4) {
            read = { ok: false, error: { code: 'too-large', file, line: 1 } }
          } else {
            read = await checkThemeZipBytes(Buffer.from(zipBase64, 'base64'))
          }
        } else if (typeof text === 'string') {
          read = checkThemeText(text, file)
        } else {
          throw invalid('"text" or "zipBase64" must be provided')
        }
        return this.answered(await this.deps.themes.add(file, read, this.showOnDevice))
      }
      case 'themes.replace':
        return this.answered(await this.deps.themes.replace(fields(params).token))
      case 'themes.remove':
        await this.deps.themes.remove(fields(params).id)
        return null
      case 'themes.path':
        return this.deps.themes.refresh().then(() => this.deps.themes.fileOf(fields(params).id))
      case 'themes.installMarketplace': {
        const { listingId, update, use } = fields(params)
        return this.answered(
          await this.deps.themes.installMarketplace(
            listingId,
            { update: update === true, use: use === true },
            this.showOnDevice,
          ),
        )
      }
      case 'themes.css': {
        const { id } = fields(params)
        if (typeof id !== 'string' || !THEME_ID.test(id)) throw invalid('Not a theme id')
        return (await this.deps.themes.readPackageCss?.(id)) ?? null
      }
      case 'themes.components': {
        const { id } = fields(params)
        if (typeof id !== 'string' || !THEME_ID.test(id)) throw invalid('Not a theme id')
        return (await this.deps.themes.readComponents?.(id)) ?? []
      }
      case 'themes.readTweakCss': {
        const { id } = fields(params)
        if (typeof id !== 'string' || !THEME_ID.test(id)) throw invalid('Not a theme id')
        return (await this.deps.themes.readTweakCss?.(id)) ?? ''
      }
      case 'themes.asset': {
        const { id, asset } = fields(params)
        if (typeof id !== 'string' || !THEME_ID.test(id)) throw invalid('Not a theme id')
        if (typeof asset !== 'string' || asset.length === 0 || asset.length > 512) {
          throw invalid('Not a theme asset path')
        }
        const loaded = (await this.deps.themes.readPackageAssetBytes?.(id, asset)) ?? null
        if (!loaded) return null
        return {
          mimeType: loaded.mimeType,
          dataBase64: loaded.bytes.toString('base64'),
        }
      }
      case 'themes.setTweak': {
        const { id, tweak, cssText } = fields(params)
        if (typeof id !== 'string' || !THEME_ID.test(id)) throw invalid('Not a theme id')
        if (!tweak || typeof tweak !== 'object' || Array.isArray(tweak)) {
          throw invalid('"tweak" must be an object')
        }
        if (cssText !== undefined && cssText !== null && typeof cssText !== 'string') {
          throw invalid('"cssText" must be a string or null')
        }
        if (!this.deps.themes.setTweak) {
          return {
            ok: false,
            error: { code: 'invalid-field', path: 'id', file: 'tweak.json', line: 1 },
          }
        }
        const res = await this.deps.themes.setTweak(id, {
          tweak: tweak as ThemeTweak,
          ...(cssText !== undefined ? { cssText: cssText as string | null } : {}),
        })
        if (!res.ok) return res
        return { ok: true, themes: this.deps.themes.hostThemes() }
      }
      case 'themes.clearTweak': {
        const { id } = fields(params)
        if (typeof id !== 'string' || !THEME_ID.test(id)) throw invalid('Not a theme id')
        await this.deps.themes.clearTweak?.(id)
        return this.deps.themes.hostThemes()
      }
      case 'themes.addTweakAsset': {
        const { id, category, fileName, dataBase64 } = fields(params)
        if (typeof id !== 'string' || !THEME_ID.test(id)) throw invalid('Not a theme id')
        const allowedCategories: readonly ThemeTweakAssetCategory[] = [
          'background',
          'font',
          'icon',
          'sound',
          'code',
          'cssImage',
        ]
        if (
          typeof category !== 'string' ||
          !allowedCategories.includes(category as ThemeTweakAssetCategory)
        ) {
          throw invalid('Invalid tweak asset category')
        }
        if (
          typeof fileName !== 'string' ||
          fileName.length === 0 ||
          fileName.length > FILE_NAME_CHARS ||
          fileName.includes('\0')
        ) {
          throw invalid(`"fileName" must be a name of 1 to ${FILE_NAME_CHARS} characters`)
        }
        if (typeof dataBase64 !== 'string') throw invalid('"dataBase64" must be a string')
        const estimated = Math.floor((dataBase64.length * 3) / 4)
        if (estimated > THEME_PACKAGE_MAX_BYTES + 4) {
          return {
            status: 'failed',
            file: fileName,
            error: { code: 'too-large', file: fileName, line: 1 },
          }
        }
        if (!this.deps.themes.addTweakAssetBytes) {
          return { status: 'failed', file: fileName, error: { code: 'unreadable' } }
        }
        const added = await this.deps.themes.addTweakAssetBytes(
          id,
          category as ThemeTweakAssetCategory,
          fileName,
          Buffer.from(dataBase64, 'base64'),
        )
        if (added.status === 'added') {
          return { status: 'added', asset: added.asset, themes: this.deps.themes.hostThemes() }
        }
        if (added.status === 'failed') return added
        return { status: 'failed', file: fileName, error: { code: 'unreadable' } }
      }
      case 'themes.removeTweakAsset': {
        const { id, asset } = fields(params)
        if (typeof id !== 'string' || !THEME_ID.test(id)) throw invalid('Not a theme id')
        if (typeof asset !== 'string' || asset.length === 0 || asset.length > 512) {
          throw invalid('Not a tweak asset path')
        }
        await this.deps.themes.removeTweakAsset?.(id, asset)
        return this.deps.themes.hostThemes()
      }
      case 'themes.exportPackage': {
        const { id, metadata } = fields(params)
        if (typeof id !== 'string' || !THEME_ID.test(id)) throw invalid('Not a theme id')
        if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
          throw invalid('"metadata" must be an object')
        }
        if (!this.deps.themes.buildMergedPackage) {
          return {
            status: 'failed',
            error: { code: 'invalid-field', path: 'id', file: 'theme.json', line: 1 },
          }
        }
        const built = await this.deps.themes.buildMergedPackage(
          id,
          metadata as ThemePackageExportMetadata,
        )
        if (!built.ok) return { status: 'failed', error: built.error }
        const zipBytes = await zipThemePackageFiles(built.pkg.files)
        const slug = themeSlug(built.pkg.theme.name) || 'theme'
        return {
          status: 'exported',
          fileName: `${slug}.zip`,
          zipBase64: zipBytes.toString('base64'),
          fileCount: built.pkg.files.length,
        }
      }
      case 'artifacts.thumbnail': {
        if (!this.deps.thumbnail) {
          throw new AdminError('unavailable', t('hostAdmin.noPreviews'))
        }
        const { id, version, layout } = fields(params)
        return this.deps.thumbnail(id, version, layout)
      }
      case 'artifacts.partThumbnail': {
        if (!this.deps.partThumbnail) {
          throw new AdminError('unavailable', t('hostAdmin.noPreviews'))
        }
        const { id, version, part } = fields(params)
        return this.deps.partThumbnail(id, version, part)
      }
      case 'artifacts.png': {
        if (!this.deps.png) throw new AdminError('unavailable', t('hostAdmin.noRender'))
        const { id, version, page, size } = fields(params)
        const image = await this.deps.png(id, version, page, size)
        return image ? `data:image/png;base64,${image.toString('base64')}` : null
      }
      case 'artifacts.printPdf': {
        if (!this.deps.printPdf) throw new AdminError('unavailable', t('hostAdmin.noPrint'))
        const { id, version } = fields(params)
        const pdf = await this.deps.printPdf(id, version)
        if (pdf.byteLength > PRINT_PDF_MAX_BYTES) {
          throw new PortRequestError({
            code: 'unsupported',
            message: t('hostAdmin.pdfTooLarge'),
            log: `PDF of ${pdf.byteLength} bytes exceeds the ${PRINT_PDF_MAX_BYTES} byte limit`,
          })
        }
        return pdf.toString('base64')
      }
      case 'host.report': {
        if (!this.deps.report) throw new AdminError('unavailable', t('hostAdmin.noReports'))
        let request: ReportRequest
        try {
          request = parseReportRequest(fields(params).request)
        } catch (error) {
          throw invalid((error as Error).message)
        }
        return this.deps.report(request)
      }
      case 'host.submitReport': {
        if (!this.deps.submitReport) {
          throw new AdminError('unavailable', t('hostAdmin.noSubmit'))
        }
        const { ref } = fields(params)
        if (typeof ref !== 'string' || ref.length > 100) throw invalid("ref must be a bundle's id")
        return this.deps.submitReport(ref)
      }
      case 'account.attach': {
        const record = fields(params)
        const account = fields(record.account)
        const id = account.id
        const email = account.email
        const name = account.name
        const avatarUrl = account.avatarUrl
        const subscription = record.subscription
        const refreshToken = record.refreshToken
        if (
          !isAccountId(id) ||
          typeof email !== 'string' ||
          email.length === 0 ||
          email.length > 320 ||
          (name !== null && (typeof name !== 'string' || name.length > 100)) ||
          (avatarUrl !== null && (typeof avatarUrl !== 'string' || avatarUrl.length > 2048)) ||
          typeof subscription !== 'string' ||
          subscription.length === 0 ||
          subscription.length > 64 ||
          typeof refreshToken !== 'string' ||
          refreshToken.length === 0 ||
          refreshToken.length > 4096
        ) {
          throw invalid('account.attach params are invalid')
        }
        if (!this.deps.attachAccount) {
          return { status: 'unsupported', accountId: null, clientId: null }
        }
        return this.deps.attachAccount({
          account: { id, email, name, avatarUrl },
          subscription,
          refreshToken,
        })
      }
      case 'sshVault.get': {
        if (!this.deps.sshVault) throw new AdminError('unavailable', 'Managed SSH is unavailable')
        return this.deps.sshVault.snapshot()
      }
      case 'sshVault.setEnabled': {
        if (!this.deps.sshVault) throw new AdminError('unavailable', 'Managed SSH is unavailable')
        const { enabled } = fields(params)
        if (typeof enabled !== 'boolean') throw invalid('enabled must be a boolean')
        return this.deps.sshVault.setEnabled(enabled)
      }
      case 'sshVault.upsertServer': {
        if (!this.deps.sshVault) throw new AdminError('unavailable', 'Managed SSH is unavailable')
        const { input } = fields(params)
        if (typeof input !== 'object' || input === null || Array.isArray(input)) {
          throw invalid('input must be an object')
        }
        const raw = input as SshServerUpsertInput
        const sanitized = raw.configFile === null ? raw : { ...raw, configFile: undefined }
        try {
          return await this.deps.sshVault.upsertServer(sanitized)
        } catch (error) {
          throw invalid(error instanceof Error ? error.message : String(error))
        }
      }
      case 'sshVault.bulkUpdateServers': {
        if (!this.deps.sshVault) throw new AdminError('unavailable', 'Managed SSH is unavailable')
        const { ids, patch } = fields(params)
        if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
          throw invalid('ids must be a list of strings')
        }
        if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
          throw invalid('patch must be an object')
        }
        try {
          return await this.deps.sshVault.bulkUpdateServers(ids, patch as SshBulkUpdatePatch)
        } catch (error) {
          throw invalid(error instanceof Error ? error.message : String(error))
        }
      }
      case 'sshVault.deleteServers': {
        if (!this.deps.sshVault) throw new AdminError('unavailable', 'Managed SSH is unavailable')
        const { ids } = fields(params)
        if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
          throw invalid('ids must be a list of strings')
        }
        return this.deps.sshVault.deleteServers(ids)
      }
      case 'sshVault.trustHostKeys': {
        if (!this.deps.sshVault) throw new AdminError('unavailable', 'Managed SSH is unavailable')
        const { entries } = fields(params)
        if (
          !Array.isArray(entries) ||
          !entries.every((e) => {
            if (typeof e !== 'object' || e === null) return false
            const rec = e as Record<string, unknown>
            return (
              typeof rec.serverId === 'string' &&
              typeof rec.algorithm === 'string' &&
              typeof rec.fingerprint === 'string' &&
              (rec.publicKeyBase64 === undefined || typeof rec.publicKeyBase64 === 'string') &&
              (rec.hostPattern === undefined || typeof rec.hostPattern === 'string') &&
              (rec.replace === undefined || typeof rec.replace === 'boolean')
            )
          })
        ) {
          throw invalid('entries must be a list of host key records')
        }
        return this.deps.sshVault.trustHostKeys(entries as SshTrustHostKeyEntry[])
      }
      case 'sshVault.upsertCredential': {
        if (!this.deps.sshVault) throw new AdminError('unavailable', 'Managed SSH is unavailable')
        const { input } = fields(params)
        if (typeof input !== 'object' || input === null || Array.isArray(input)) {
          throw invalid('input must be an object')
        }
        try {
          return await this.deps.sshVault.upsertCredential(input as SshCredentialUpsertInput)
        } catch (error) {
          if (error instanceof SshSecretsError) throw error
          throw invalid(error instanceof Error ? error.message : String(error))
        }
      }
      case 'sshVault.deleteCredential': {
        if (!this.deps.sshVault) throw new AdminError('unavailable', 'Managed SSH is unavailable')
        const { id } = fields(params)
        if (typeof id !== 'string' || !id) throw invalid('id must be a string')
        return this.deps.sshVault.deleteCredential(id)
      }
      case 'sshVault.discoverConfig': {
        if (!this.deps.sshVault) throw new AdminError('unavailable', 'Managed SSH is unavailable')
        return this.deps.sshVault.discoverFromSshConfig()
      }
      case 'sshVault.importServers': {
        if (!this.deps.sshVault) throw new AdminError('unavailable', 'Managed SSH is unavailable')
        const { candidates, options } = fields(params)
        if (
          !Array.isArray(candidates) ||
          !candidates.every((c) => typeof c === 'object' && c !== null && !Array.isArray(c))
        ) {
          throw invalid('candidates must be an array of objects')
        }
        try {
          return await this.deps.sshVault.importServers(
            candidates as SshImportCandidate[],
            options as SshBatchImportOptions | undefined,
          )
        } catch (error) {
          throw invalid(error instanceof Error ? error.message : String(error))
        }
      }
      case 'sshVault.queryAudit': {
        if (!this.deps.sshAudit) throw new AdminError('unavailable', 'Managed SSH is unavailable')
        const raw = params === undefined ? {} : fields(params)
        const query = raw.query as SshAuditQuery | undefined
        return this.deps.sshAudit.query(query)
      }
      case 'sshVault.exportAudit': {
        if (!this.deps.sshAudit) throw new AdminError('unavailable', 'Managed SSH is unavailable')
        return this.deps.sshAudit.exportJsonl()
      }
      case 'sshVault.inspectKeyFile': {
        if (!this.deps.sshVault) throw new AdminError('unavailable', 'Managed SSH is unavailable')
        const { filePath } = fields(params)
        if (typeof filePath !== 'string') throw invalid('filePath must be a string')
        return inspectLocalSshKeyFile(filePath)
      }
      case 'avatars.load': {
        const { url } = fields(params)
        if (typeof url !== 'string' || url.length === 0 || url.length > AVATAR_URL_CHARS) {
          throw invalid(`url must be a string of 1 to ${AVATAR_URL_CHARS} characters`)
        }
        if (!this.deps.avatars) return null
        return this.deps.avatars.load(url)
      }
      case 'forwards.status': {
        if (!this.deps.forwards) {
          return {
            enabled: this.deps.settings.get().remote.allowUserForwards,
            activeTunnels: [],
          }
        }
        return this.deps.forwards.status()
      }
      case 'forwards.disconnectAll': {
        if (!this.deps.forwards) {
          return {
            enabled: this.deps.settings.get().remote.allowUserForwards,
            activeTunnels: [],
          }
        }
        return this.deps.forwards.disconnectAll()
      }
      case 'forwards.listPorts': {
        if (!this.deps.forwards) return []
        return this.deps.forwards.listPorts()
      }
      case 'inbox.status': {
        if (!this.deps.inbox) {
          throw new AdminError('unavailable', 'File inbox status is unavailable on this host')
        }
        return this.deps.inbox.status()
      }
      case 'sync.status': {
        if (!this.deps.sync) {
          throw new AdminError('unavailable', 'Cloud sync is unavailable on this host')
        }
        return this.deps.sync.getState()
      }
      case 'sync.now': {
        if (!this.deps.sync) {
          throw new AdminError('unavailable', 'Cloud sync is unavailable on this host')
        }
        return this.deps.sync.syncNow()
      }
      case 'sync.setEnabled': {
        if (!this.deps.sync) {
          throw new AdminError('unavailable', 'Cloud sync is unavailable on this host')
        }
        const enabled = (params as { enabled?: unknown } | undefined)?.enabled
        if (typeof enabled !== 'boolean') throw invalid('enabled must be a boolean')
        return this.deps.sync.setEnabled(enabled)
      }
      case 'sync.setDomain': {
        if (!this.deps.sync) {
          throw new AdminError('unavailable', 'Cloud sync is unavailable on this host')
        }
        const raw = params as { domain?: unknown; enabled?: unknown } | undefined
        if (!isConfigSyncDomainKey(raw?.domain)) throw invalid('domain is invalid')
        if (typeof raw?.enabled !== 'boolean') throw invalid('enabled must be a boolean')
        return this.deps.sync.setDomainEnabled(raw.domain, raw.enabled)
      }
      case 'sync.setBotPersonasBackupOnly': {
        if (!this.deps.sync?.setBotPersonasBackupOnly) {
          throw new AdminError('unavailable', 'Cloud sync is unavailable on this host')
        }
        const backupOnly = (params as { backupOnly?: unknown } | undefined)?.backupOnly
        if (typeof backupOnly !== 'boolean') throw invalid('backupOnly must be a boolean')
        return this.deps.sync.setBotPersonasBackupOnly(backupOnly)
      }
      case 'sync.takeoverBot': {
        if (!this.deps.sync?.takeoverBot) {
          throw new AdminError('unavailable', 'Cloud sync is unavailable on this host')
        }
        const raw = params as { botId?: unknown; fallback?: unknown } | undefined
        let botId: string
        let fallback: ConfigSyncBotTakeoverFallback | undefined
        try {
          botId = parseTakeoverBotId(raw?.botId)
          fallback = parseBotTakeoverFallback(raw?.fallback)
        } catch (error) {
          throw invalid(error instanceof Error ? error.message : String(error))
        }
        return this.deps.sync.takeoverBot(botId, fallback)
      }
      case 'sync.setAutoTrustHandoff': {
        if (!this.deps.sync) {
          throw new AdminError('unavailable', 'Cloud sync is unavailable on this host')
        }
        const enabled = (params as { enabled?: unknown } | undefined)?.enabled
        if (typeof enabled !== 'boolean') throw invalid('enabled must be a boolean')
        return this.deps.sync.setAutoTrustKeyHandoff(enabled)
      }
      case 'sync.setRequireExecutableGate': {
        if (!this.deps.sync) {
          throw new AdminError('unavailable', 'Cloud sync is unavailable on this host')
        }
        const enabled = (params as { enabled?: unknown } | undefined)?.enabled
        if (typeof enabled !== 'boolean') throw invalid('enabled must be a boolean')
        return this.deps.sync.setRequireExecutableGate(enabled)
      }
      case 'sync.setBackend': {
        if (!this.deps.sync) {
          throw new AdminError('unavailable', 'Cloud sync is unavailable on this host')
        }
        const backendId = (params as { backendId?: unknown } | undefined)?.backendId
        if (typeof backendId !== 'string' || !backendId.trim()) {
          throw invalid('backendId must be a non-empty string')
        }
        return this.deps.sync.setBackend(backendId.trim())
      }
      case 'sync.handoff': {
        if (!this.deps.sync) {
          throw new AdminError('unavailable', 'Cloud sync is unavailable on this host')
        }
        const targetHostId = (params as { targetHostId?: unknown } | undefined)?.targetHostId
        if (targetHostId !== undefined && typeof targetHostId !== 'string') {
          throw invalid('targetHostId must be a string')
        }
        return this.deps.sync.requestKeyHandoff(targetHostId)
      }
      case 'storage.scan': {
        if (!this.deps.storage) {
          throw new AdminError('unavailable', t('hostAdmin.noStorage'))
        }
        return this.deps.storage.scan()
      }
      case 'storage.clean': {
        if (!this.deps.storage) {
          throw new AdminError('unavailable', t('hostAdmin.noStorage'))
        }
        const categories = parseCleanableCategories(fields(params).categories)
        if (!categories) {
          throw invalid('categories must be a non-empty list of cleanable storage categories')
        }
        return this.deps.storage.clean(categories)
      }
    }
  }

  /** Broadcasts updated Cloud Sync state to paired owner devices when they do not have it yet. */
  syncChanged(state: ConfigSyncState): void {
    const sent = JSON.stringify(state)
    if (sent !== this.sentSync) this.deps.send({ type: 'sync.changed', state }, null)
    this.sentSync = sent
  }
}
