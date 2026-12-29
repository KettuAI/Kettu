// Host-side security gate, single-controller mutex, Computer Use coordinator, and dual-path
// transport (RPC + raw binary Data Lane) for Kettu Remote Desktop (`sh.kettu.remote-desktop`).

import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  ComputerScreenCallError,
  parseComputerScreenCall,
  type ComputerScreenCall,
} from '@shared/computer-screen'
import type {
  ComputerAct,
  ComputerHold,
  ComputerScreenToolName,
  ComputerUseSettings,
  RemoteComputerCallResult,
  RemoteComputerCaller,
  RemoteComputerControlAction,
  RemoteComputerHoldSnapshot,
} from '@shared/computer-use'
import { CONTROL_WAIT_MS, ControlWait, SurfaceControls } from '@shared/control'
import { portError } from '@shared/hosts-text'
import type { PortChannel } from '@shared/port-channel'
import { PortRequestError, type PortError, type ToPort } from '@shared/port-rpc'
import type { MuxStream } from '@shared/remote/stream-mux'
import {
  REMOTE_DESKTOP_ID,
  byteToFrameKind,
  decodeRemoteDesktopVideoFrame,
  encodeRemoteDesktopControlMessage,
  encodeRemoteDesktopVideoFrame,
  isRemoteDesktopCodec,
  isRemoteDesktopMode,
  isRemoteDesktopPermissionKind,
  isRemoteDesktopQuality,
  isRemoteDesktopLocalMethod,
  parseRemoteDesktopViewerControl,
  pluginSupportsRemoteDesktopInputReleaseAll,
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_MAX_VIDEO_PAYLOAD_BYTES,
  REMOTE_DESKTOP_RUNAWAY_IN_FLIGHT_FRAMES,
  REMOTE_DESKTOP_SCTP_MAX_BUFFERED_BYTES,
  REMOTE_DESKTOP_VIDEO_CHANNEL,
  REMOTE_DESKTOP_VIDEO_HEADER_BYTES,
  REMOTE_DESKTOP_VIDEO_PROTOCOL_VERSION,
  RemoteDesktopControlDecoder,
  RemoteDesktopVideoStreamDecoder,
  sanitizeRemoteDesktopInputEvent,
  type RemoteDesktopAgentOperator,
  type RemoteDesktopCloseReason,
  type RemoteDesktopCodec,
  type RemoteDesktopControllerInfo,
  type RemoteDesktopDisplay,
  type RemoteDesktopEvent,
  type RemoteDesktopHostToPluginControl,
  type RemoteDesktopHostToViewerControl,
  type RemoteDesktopHostStatus,
  type RemoteDesktopIndicatorState,
  type RemoteDesktopInputEvent,
  type RemoteDesktopMode,
  type RemoteDesktopModifier,
  type RemoteDesktopNoticeCode,
  type RemoteDesktopOpenParams,
  type RemoteDesktopOpenResult,
  type RemoteDesktopPointerEvent,
  type RemoteDesktopQuality,
  type RemoteDesktopSettings,
  type RemoteDesktopVideoPacket,
} from '@shared/remote-desktop'
import { typedText, type RemoteDesktopOwnClipboard } from '@shared/remote-desktop-clipboard'
import type { DataLaneRouter, IncomingLaneRequest } from '../../remote-host/data-lane'
import type { NativePluginLogger } from '../native-plugins/host'
import { ClipboardShare, PASTE_MS, type CameText } from './clipboard'
import {
  LocalRemoteDesktopPluginBridge,
  type RemoteDesktopPluginBridge,
  type RemoteDesktopPluginState,
  type RemoteDesktopPluginViewerStreams,
} from './plugin-bridge'
import {
  inspectMacDisplayState,
  wakeMacDisplay,
  type DisplaySleepBlocker,
  type DisplayStateInspector,
  type DisplayWaker,
  type MacDisplayPowerState,
} from './display-wake'
import { lockHostScreen, type ScreenLocker } from './screen-lock'
import { ScreenLockNotices } from './screen-lock-notices'
import {
  agentFailure,
  agentSessionKey,
  agentStoppedFailure,
  asRecord,
  EMPTY_U8,
  NO_PROGRAM_MESSAGE,
  requireViewerId,
  SILENT_LOG,
  sleep,
  toPortError,
  transportHintFromVia,
} from './host-helpers'
import { RemoteDrag } from './window-drag'

/** Identity attached to every incoming local, remote, or automated Agent Remote Desktop stream. */
export interface RemoteDesktopCaller {
  kind: 'local' | 'remote' | 'agent'
  deviceId: string
  deviceName: string
  via: 'direct' | 'p2p' | 'relay' | 'local'
  /** Caller authorization role; isolated external Bot sessions are always rejected. */
  role?: 'owner' | 'bot'
  /** Present when `kind === 'agent'`: identifies the calling Agent & session for overlay/hub provenance. */
  agent?: {
    agentId: string
    agentName: string
    sourceHostName: string
    sourceSessionId: string
    sessionTitle?: string
  }
}

export interface RemoteDesktopHostServiceDeps {
  /** False on headless Linux daemons; true on macOS/Windows desktop hosts. */
  supported: boolean
  platform?: NodeJS.Platform
  /** Reads the live `settings.remoteDesktop` slice. */
  getSettings(): RemoteDesktopSettings
  /** Reads the live `settings.computerUse.enabled` switch (defaults to true when omitted). */
  getComputerUseEnabled?: () => boolean
  /** Reads the independent local-only `settings.computerUse.allowRemoteAgentAutomation` switch. */
  getAllowRemoteAgentAutomation?: () => boolean
  /** Display name of this host for clear cross-host setup/error guidance. */
  getHostName?: () => string
  /** Where the program is that captures the screen and sends input; null in a build without it. */
  program: string | null
  /** Current Computer Use hold, if an agent turn is actively holding the desktop. */
  getComputerHold?: () => ComputerHold | null
  /** Pauses / takes over an active Computer Use session when a human remote controller acts. */
  pauseComputerUse?: (sessionId: string) => void | Promise<void>
  /** Notified whenever the top-of-screen indicator pill should show, update, or hide. */
  onIndicatorChange?: (indicator: RemoteDesktopIndicatorState | null) => void
  /** Notified right before a remote pointer event is injected into this computer. */
  onPointerInput?: (event: RemoteDesktopPointerEvent, onPrimaryDisplay: boolean) => void
  /** This computer's clipboard, where it can be shared. */
  clipboard?: RemoteDesktopOwnClipboard
  /** Injectable OS screen lock callback used when `autoLockOnDisconnect` is enabled. */
  lockScreen?: ScreenLocker
  /** Whether the OS session is locked now; null when that cannot be told. */
  isScreenLocked?: () => Promise<boolean | null>
  /** Injectable macOS display wake callback used when 0 active displays are reported. */
  wakeDisplay?: DisplayWaker
  /** Injectable macOS display power-state inspector distinguishing asleep vs headless hosts. */
  inspectDisplayState?: DisplayStateInspector
  /** Session-scoped assertion preventing idle display sleep while viewers are actively streaming. */
  displaySleepBlocker?: DisplaySleepBlocker
  /** Retry intervals (ms) between `rd.probe` polls after waking a sleeping macOS display. */
  wakeRetryDelaysMs?: readonly number[]
  /** Injectable plugin bridge (defaults to `LocalRemoteDesktopPluginBridge`). */
  bridge?: RemoteDesktopPluginBridge
  /** Optional override for `caller.kind = 'agent'` on-demand frame capture timeout (tests). */
  agentFrameTimeoutMs?: number
  /** Optional override for `caller.kind = 'agent'` idle auto-release timeout (tests). */
  agentIdleReleaseMs?: number
  socketDir?: string
  log?: NativePluginLogger
}

/** Messages carried over a cross-process binary Data Lane bridge port (`remote-host` <-> `main`). */
export type RemoteDesktopLanePortMessage =
  | { type: 'lane.data'; data: Uint8Array }
  | { type: 'lane.backpressure'; bufferedBytes: number }
  | { type: 'lane.end' }
  | { type: 'lane.close'; error?: PortError }
  | { type: 'lane.ack'; ok: true }
  | { type: 'lane.ack'; ok: false; error: PortError }

interface ClientPortEntry {
  readonly port: PortChannel
  readonly caller: RemoteDesktopCaller
  readonly viewerIds: Set<string>
}

interface ViewerRecord {
  readonly viewerId: string
  readonly caller: RemoteDesktopCaller
  readonly portEntry: ClientPortEntry | null
  readonly pluginStreams: RemoteDesktopPluginViewerStreams
  readonly videoDecoder: RemoteDesktopVideoStreamDecoder
  mode: RemoteDesktopMode
  quality: RemoteDesktopQuality
  codec: RemoteDesktopCodec
  displayIndex: number
  mapPrimaryModifier: boolean
  /** Whether it can take part in sharing the clipboard. */
  clipboard: boolean
  paused: boolean
  width: number
  height: number
  hardwareEncoder: boolean
  /** Optional raw binary Data Lane stream attached for zero-base64 `rd/video` delivery. */
  dataLaneVideo: DataLaneOutputSink | null
  /** Optional raw binary Data Lane stream attached for `rd/control` delivery. */
  dataLaneControl: DataLaneOutputSink | null
  /** Unacknowledged RPC frame sequence numbers (bounded only by runaway safety net). */
  inFlightSeqs: number[]
  /** Set once on extreme runaway RPC backlog so deltas drop cleanly until the next IDR arrives. */
  waitingForKeyframe: boolean
  /** Packet-boundary framing cursor for zero-copy raw binary Data Lane `rd/video` streaming. */
  dataLanePacketRemaining: number
  dataLaneSkippingPacket: boolean
  dataLaneHeaderPending: Uint8Array
  dataLaneWaitingForKeyframe: boolean
  /** Latest `avcC` config packet cached for replay before recovery keyframes. */
  lastConfigPacket: RemoteDesktopVideoPacket | null
  /** True until the viewer acks a frame at or after `lastConfigPacket.seq`, or on keyframe request. */
  needsConfigReplay: boolean
  /** Avoids emitting a duplicate `config` when the previous RPC packet was already `config`. */
  lastDeliveredWasConfig: boolean
  /** Deferred `session.start` control frame flushed right after `remoteDesktop.open` responds. */
  pendingStart: RemoteDesktopHostToPluginControl | null
  /** Key codes currently pressed down by this viewer (fallback release for programs <= 1.1.0). */
  readonly pressedKeys: Set<string>
  /** True from a `no_active_display` notice until a display is back. */
  noActiveDisplayNotified?: boolean
  closing: boolean
}

interface DataLaneOutputSink {
  write(data: Uint8Array): Promise<void>
  close(error?: PortError): void
  bufferedBytes?(): number
}

interface VideoAckMetrics {
  recvAtUs?: number
  bytes?: number
  decodeMs?: number
}

interface AgentFrameWaiter {
  resolve(packet: RemoteDesktopVideoPacket): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

interface AgentVisionSession {
  readonly key: string
  readonly deviceId: string
  readonly sourceSessionId: string
  readonly viewerId: string
  readonly agentId: string
  readonly agentName: string
  readonly sourceHostName: string
  readonly sessionTitle: string
  lastAction: 'read' | 'act' | null
  lastAct: ComputerAct | null
  actSeq: number
  idleTimer: ReturnType<typeof setTimeout> | null
  readonly frameWaiters: Set<AgentFrameWaiter>
}

type AgentOpenOutcome =
  | { ok: true; session: AgentVisionSession; viewer: ViewerRecord }
  | { ok: false; failure: RemoteComputerCallResult }

interface InFlightAgentOpen {
  readonly key: string
  readonly deviceId: string
  readonly sourceSessionId: string
  aborted: 'stopped' | 'released' | 'disconnected' | 'disabled' | null
  promise: Promise<AgentOpenOutcome>
}

const DEFAULT_AGENT_FRAME_TIMEOUT_MS = 8_000
const DEFAULT_AGENT_IDLE_RELEASE_MS = 2 * 60_000
const MAX_AGENT_SNAPSHOT_BYTES = 3_145_728
const DEFAULT_MAC_WAKE_RETRY_DELAYS_MS: readonly number[] = [150, 250, 400, 500, 600, 700]
// The Windows helper reports display changes every 3 s, so an empty list that outlives one report is
// not just a display mode switch.
const NO_ACTIVE_DISPLAY_CONFIRM_MS = 3_500
const DISPLAY_ASLEEP_NOTICE_MESSAGE = 'Host display is asleep and could not be woken.'
const NO_ACTIVE_DISPLAY_NOTICE_MESSAGE = 'No active display is available on the host computer.'

interface MacDisplayWakeResult {
  displays: RemoteDesktopDisplay[]
  displayState: MacDisplayPowerState
}

export class RemoteDesktopHostService {
  private readonly platform: NodeJS.Platform
  private readonly log: NativePluginLogger
  private readonly bridge: RemoteDesktopPluginBridge
  private readonly ownsBridge: boolean
  private readonly lockScreen: ScreenLocker
  private readonly wakeDisplay: DisplayWaker
  private readonly inspectDisplayState: DisplayStateInspector
  private readonly displaySleepBlocker: DisplaySleepBlocker | null
  private readonly wakeRetryDelaysMs: readonly number[]

  private readonly ports = new Set<ClientPortEntry>()
  private readonly viewers = new Map<string, ViewerRecord>()
  private readonly agentSessions = new Map<string, AgentVisionSession>()
  private readonly agentByViewerId = new Map<string, AgentVisionSession>()
  private readonly agentOpenInFlight = new Map<string, InFlightAgentOpen>()
  private readonly stoppedAgentKeys = new Set<string>()
  private readonly stoppedAgentTurns = new Map<string, string | null>()
  private readonly agentLastTurnId = new Map<string, string>()
  private readonly agentControls: SurfaceControls

  private activeControllerId: string | null = null
  /** The drag of the device in control, for this app's own windows to tell when it moves them. */
  readonly drag = new RemoteDrag((event) => {
    const viewer = this.activeControllerId ? this.viewers.get(this.activeControllerId) : undefined
    void viewer?.pluginStreams.sendControl({ type: 'input', event }).catch(() => {})
  })
  private pluginState: RemoteDesktopPluginState
  private hasProbedState: boolean
  private initialProbeInFlight: Promise<boolean> | null = null
  private displayWakeInFlight: Promise<MacDisplayWakeResult> | null = null
  private noActiveDisplayTimer: ReturnType<typeof setTimeout> | null = null
  private displaySleepBlockerId: number | null = null
  private probeEpoch = 0
  private openingViewers = 0
  private bridgeOps = 0
  private idleStopInFlight: Promise<void> | null = null
  private lastIndicatorJson: string | null = null
  private unsubBridgeState: (() => void) | null = null
  private unsubBridgeRunState: (() => void) | null = null
  private disposed = false
  private readonly screenLock: ScreenLockNotices<ViewerRecord>
  private readonly clipboard: ClipboardShare | null
  /** What came for the clipboard goes there in turn, and before any input that came after it. */
  private clipboardWork: Promise<void> | null = null

  constructor(private readonly deps: RemoteDesktopHostServiceDeps) {
    this.platform = deps.platform ?? process.platform
    this.log = deps.log ?? SILENT_LOG
    this.clipboard = deps.clipboard
      ? new ClipboardShare(deps.clipboard, (message) => this.log.warn(message))
      : null
    this.lockScreen = deps.lockScreen ?? (() => lockHostScreen(this.platform))
    this.wakeDisplay = deps.wakeDisplay ?? (() => wakeMacDisplay({ platform: this.platform }))
    this.inspectDisplayState =
      deps.inspectDisplayState ??
      ((activeDisplayCount?: number) =>
        inspectMacDisplayState({ platform: this.platform, activeDisplayCount }))
    this.displaySleepBlocker = deps.displaySleepBlocker ?? null
    this.wakeRetryDelaysMs = deps.wakeRetryDelaysMs ?? DEFAULT_MAC_WAKE_RETRY_DELAYS_MS
    this.agentControls = new SurfaceControls({
      changed: () => {
        this.syncIndicator()
        this.broadcastStatus()
      },
    })
    this.screenLock = new ScreenLockNotices({
      isScreenLocked: deps.isScreenLocked,
      viewers: () => [...this.viewers.values()],
      notice: (viewer, code, message) => this.emitNoticeToViewer(viewer, code, message),
      rejectFrameWaiters: (viewerId, message) => this.rejectAgentFrameWaiters(viewerId, message),
    })

    if (deps.bridge) {
      this.bridge = deps.bridge
      this.ownsBridge = false
    } else {
      this.bridge = new LocalRemoteDesktopPluginBridge({
        platform: this.platform,
        socketDir: deps.socketDir,
        log: this.log,
      })
      this.ownsBridge = true
    }

    this.pluginState = this.bridge.state
    this.hasProbedState = this.pluginState.version !== null
    this.unsubBridgeState = this.bridge.onStateChange((state) => {
      this.pluginState = state
      if (state.version !== null) {
        this.hasProbedState = true
      }
      this.syncNoActiveDisplayNotice()
      this.broadcastStatus()
    })
    this.unsubBridgeRunState = this.bridge.onRunStateChange((runState) => {
      if (runState.state === 'failed' || runState.state === 'off') {
        if (this.viewers.size > 0) {
          void this.disconnectAll('plugin_stopped')
        }
      }
      this.broadcastStatus()
    })
  }

  /** Reads the permissions and displays once at the start, when Remote Desktop is on. */
  async start(): Promise<void> {
    await this.ensureInitialStatusProbed()
    this.broadcastStatus()
  }

  /** Ends every session and then the program, which runs only while Remote Desktop is on. */
  private async stopProgram(): Promise<void> {
    this.probeEpoch++
    this.initialProbeInFlight = null
    this.displayWakeInFlight = null
    await this.disconnectAll('disabled')
    // Turned on again meanwhile.
    if (this.isTurnedOn()) return
    await this.bridge.stop()
    this.hasProbedState = this.bridge.state.version !== null
    this.broadcastStatus()
  }

  /** Returns the current host status snapshot (safe to expose to local UI and paired owner devices). */
  getStatus(): RemoteDesktopHostStatus {
    const settings = this.deps.getSettings()
    const installed = this.deps.supported && this.deps.program !== null
    const permissions = this.effectivePermissions()
    const permissionsReady =
      this.platform === 'darwin' ? permissions.screenRecording && permissions.accessibility : true
    const activeController = this.activeControllerInfo()
    const agentOperator = this.currentAgentOperator()

    return {
      supported: installed,
      installed,
      enabled: installed && settings.enabled,
      permissions,
      permissionsReady: installed ? permissionsReady : false,
      hardwareEncoder: this.pluginState.hardwareEncoder,
      displays: structuredClone(this.pluginState.displays),
      activeController,
      viewerCount: this.viewers.size,
      agentOperator,
    }
  }

  /** Current top-of-screen indicator state, or null when no remote desktop viewer is connected. */
  getIndicatorState(): RemoteDesktopIndicatorState | null {
    if (this.viewers.size === 0) return null
    const controller = this.activeControllerInfo()
    if (controller) {
      return {
        mode: 'control',
        deviceId: controller.deviceId,
        deviceName: controller.deviceName,
        viewerCount: this.viewers.size,
        ...(controller.agentName ? { agentName: controller.agentName } : {}),
        ...(controller.sourceHostName ? { sourceHostName: controller.sourceHostName } : {}),
      }
    }
    const first = this.viewers.values().next().value
    if (!first) return null
    return {
      mode: 'view',
      deviceId: first.caller.deviceId,
      deviceName: first.caller.deviceName,
      viewerCount: this.viewers.size,
      ...(first.caller.agent?.agentName ? { agentName: first.caller.agent.agentName } : {}),
      ...(first.caller.agent?.sourceHostName
        ? { sourceHostName: first.caller.agent.sourceHostName }
        : {}),
    }
  }

  /** Notified by main when `settings.remoteDesktop` changes. */
  onSettingsChanged(next: RemoteDesktopSettings): void {
    if (!next.enabled) void this.stopProgram()
    this.syncClipboard()
    for (const viewer of this.viewers.values()) {
      if (viewer.mapPrimaryModifier !== next.smartModifierMap) {
        viewer.mapPrimaryModifier = next.smartModifierMap
        void viewer.pluginStreams
          .sendControl({
            type: 'session.setModifierMap',
            mapPrimaryModifier: next.smartModifierMap,
          })
          .catch(() => {})
      }
    }
    this.broadcastStatus()
    if (next.enabled && !this.hasProbedState) {
      void this.ensureInitialStatusProbed().then((changed) => {
        if (changed) this.broadcastStatus()
      })
    }
  }

  /** Notified by main when Computer Use hold changes. */
  onComputerHoldChanged(): void {
    this.broadcastStatus()
  }

  /**
   * Notified by main when `settings.computerUse` changes: turning `enabled` off immediately ends
   * every active `caller.kind = 'agent'` vision session (local and cross-host); turning
   * `allowRemoteAgentAutomation` off immediately terminates cross-host agent vision sessions.
   * Global setting toggles never write turn-scoped `stoppedAgentKeys`, so re-enabling allows the
   * same session to resume without waiting for an explicit `release`.
   */
  onComputerUseSettingsChanged(next: ComputerUseSettings): void {
    if (next.enabled && next.allowRemoteAgentAutomation) return
    for (const entry of [...this.agentOpenInFlight.values()]) {
      if (next.enabled && entry.deviceId === 'local') continue
      entry.aborted = 'disabled'
      this.agentOpenInFlight.delete(entry.key)
      this.agentControls.forget(entry.key)
    }
    for (const session of [...this.agentSessions.values()]) {
      if (next.enabled && session.deviceId === 'local') continue
      this.agentControls.forget(session.key)
      const viewer = this.viewers.get(session.viewerId)
      if (viewer) {
        void this.closeViewer(viewer, 'disabled', false)
      } else {
        this.cleanupAgentSession(
          session,
          !next.enabled
            ? 'Computer use was turned off.'
            : 'Remote Agent automation was turned off.',
        )
      }
    }
  }

  /**
   * Executes a `computer_screen_snapshot` or `computer_screen_act` call from a local or paired
   * computer's Agent using `caller.kind = 'agent'`, sharing the single-controller mutex with human
   * Remote Desktop viewers and enforcing the local-only automation toggle + shortcut policy.
   */
  async handleAgentCall(
    deviceId: string,
    caller: RemoteComputerCaller,
    tool: ComputerScreenToolName,
    input: Record<string, unknown>,
    role: 'owner' | 'bot' = 'owner',
  ): Promise<RemoteComputerCallResult> {
    if (this.disposed) {
      return agentFailure('unavailable', 'Remote Desktop service is shutting down.')
    }
    if (role === 'bot') {
      return agentFailure('unavailable', 'External bot sessions may not access Remote Desktop.')
    }
    const hostLabel = this.deps.getHostName?.().trim() || 'this computer'
    const isCrossHost = deviceId !== 'local'
    const key = agentSessionKey(deviceId, caller.sourceSessionId)
    const turnId = caller.turnId?.trim() || undefined
    if (turnId) {
      if (this.stoppedAgentKeys.has(key) && this.stoppedAgentTurns.get(key) !== turnId) {
        this.stoppedAgentKeys.delete(key)
        this.stoppedAgentTurns.delete(key)
      }
      this.agentLastTurnId.set(key, turnId)
    }

    if (this.stoppedAgentKeys.has(key)) {
      return agentStoppedFailure(isCrossHost ? hostLabel : undefined)
    }
    if (this.deps.getComputerUseEnabled?.() === false) {
      return agentFailure(
        'unavailable',
        `Computer use is turned off on “${hostLabel}”. Turn on Computer use on “${hostLabel}” in Settings › Permissions › Computer use first.`,
        null,
        'host_disabled',
      )
    }
    if (isCrossHost && this.deps.getAllowRemoteAgentAutomation?.() !== true) {
      return agentFailure(
        'unavailable',
        `Pairing permission limit: Remote Agent automation is turned off on “${hostLabel}”. Turn on “Allow paired computers’ Agents to automate this computer” locally on “${hostLabel}” in Settings › Permissions › Computer use or Remote Desktop.`,
        null,
        'pairing_permission',
      )
    }

    let program: string
    try {
      program = this.assertHostReadyForStreaming()
    } catch (error) {
      return agentFailure(
        'unavailable',
        error instanceof Error ? error.message : 'Remote Desktop is not ready on this computer.',
      )
    }

    let parsed: ComputerScreenCall
    try {
      parsed = parseComputerScreenCall(
        tool,
        input,
        this.platform === 'darwin' || this.platform === 'win32' || this.platform === 'linux'
          ? this.platform
          : 'linux',
      )
    } catch (error) {
      if (error instanceof ComputerScreenCallError) {
        return agentFailure(error.code, error.message)
      }
      return agentFailure('invalid', error instanceof Error ? error.message : String(error))
    }

    const wasAlreadyRunning = this.bridge.runState.state === 'running'
    let pluginState: RemoteDesktopPluginState
    this.bridgeOps++
    try {
      pluginState = await this.ensurePluginStarted(program)
      this.pluginState = pluginState
    } catch (error) {
      this.bridgeOps--
      const disallowed = this.checkAgentCallAllowed(key, isCrossHost, hostLabel)
      if (disallowed) return disallowed
      return agentFailure(
        'failed',
        `Could not start Remote Desktop on “${hostLabel}”: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    this.bridgeOps--

    const postStartDisallowed = this.checkAgentCallAllowed(key, isCrossHost, hostLabel)
    if (postStartDisallowed) return postStartDisallowed

    const perms = this.effectivePermissions()
    if (this.platform === 'darwin' && (!perms.screenRecording || !perms.accessibility)) {
      const missing: string[] = []
      if (!perms.screenRecording) missing.push('Screen Recording')
      if (!perms.accessibility) missing.push('Accessibility')
      return agentFailure(
        'unavailable',
        `Remote Desktop on “${hostLabel}” needs ${missing.join(' and ')} permission. Grant it locally on “${hostLabel}” in System Settings first.`,
      )
    }

    if (
      this.platform === 'darwin' &&
      !(parsed.tool === 'computer_screen_act' && parsed.action === 'ask_user')
    ) {
      const existingSession = this.agentSessions.get(key)
      const existingViewer = existingSession
        ? this.viewers.get(existingSession.viewerId)
        : undefined
      const needsFreshProbe =
        wasAlreadyRunning && (!existingViewer || existingViewer.closing || existingViewer.paused)
      const wake = await this.ensureMacDisplaysAwake({ forceProbe: needsFreshProbe })
      const postWakeDisallowed = this.checkAgentCallAllowed(key, isCrossHost, hostLabel)
      if (postWakeDisallowed) return postWakeDisallowed
      const freshPerms = this.effectivePermissions()
      if (!freshPerms.screenRecording || !freshPerms.accessibility) {
        const missing: string[] = []
        if (!freshPerms.screenRecording) missing.push('Screen Recording')
        if (!freshPerms.accessibility) missing.push('Accessibility')
        return agentFailure(
          'unavailable',
          `Remote Desktop on “${hostLabel}” needs ${missing.join(' and ')} permission. Grant it locally on “${hostLabel}” in System Settings first.`,
        )
      }
      if (wake.displays.length === 0) {
        return agentFailure(
          'unavailable',
          wake.displayState === 'asleep'
            ? `Display on “${hostLabel}” is asleep and could not be woken.`
            : `No active display is available on “${hostLabel}”.`,
        )
      }
    }

    const resolved = await this.ensureAgentVisionSession(
      key,
      deviceId,
      caller,
      parsed.displayIndex ?? 0,
      hostLabel,
    )
    if (!resolved.ok) return resolved.failure
    const { session, viewer } = resolved

    if (viewer.closing || this.viewers.get(viewer.viewerId) !== viewer) {
      return agentFailure('unavailable', `Remote Desktop session on “${hostLabel}” ended.`)
    }

    this.touchAgentIdleTimer(session)

    if (parsed.displayIndex !== undefined && parsed.displayIndex !== viewer.displayIndex) {
      await this.handleSelectDisplay(viewer, parsed.displayIndex).catch(() => {})
    }

    if (parsed.tool === 'computer_screen_act' && parsed.action === 'ask_user') {
      session.lastAction = 'act'
      // Release active controller mutex so the user can interact with the remote screen immediately.
      await this.demoteAgentViewerToView(viewer)
      const preAskDisallowed = this.checkAgentCallAllowed(key, isCrossHost, hostLabel)
      if (preAskDisallowed) return preAskDisallowed
      if (viewer.closing || this.viewers.get(viewer.viewerId) !== viewer) {
        return agentFailure('unavailable', `Remote Desktop session on “${hostLabel}” ended.`)
      }
      try {
        const outcome = await this.agentControls.ask(
          key,
          {
            step: parsed.step,
            target: parsed.target ?? this.displayLabel(viewer.displayIndex),
            reason: parsed.reason,
          },
          { deadline: Date.now() + CONTROL_WAIT_MS },
        )
        if (this.stoppedAgentKeys.has(key)) return agentStoppedFailure()
        if (this.deps.getComputerUseEnabled?.() === false) {
          return agentFailure('unavailable', `Computer use was turned off on “${hostLabel}”.`)
        }
        if (isCrossHost && this.deps.getAllowRemoteAgentAutomation?.() !== true) {
          return agentFailure(
            'unavailable',
            `Remote Agent automation was turned off on “${hostLabel}”.`,
          )
        }
        if (!this.deps.getSettings().enabled) {
          return agentFailure('unavailable', `Remote Desktop was turned off on “${hostLabel}”.`)
        }
        if (viewer.closing || this.viewers.get(viewer.viewerId) !== viewer) {
          return agentFailure('unavailable', `Remote Desktop session on “${hostLabel}” ended.`)
        }
        await this.reacquireAgentControlIfFree(viewer)
        return {
          content: [
            {
              type: 'text',
              text:
                outcome === 'done'
                  ? 'The user finished the step. Call computer_screen_snapshot to inspect the updated screen.'
                  : 'The user skipped that step.',
            },
          ],
          structuredContent: { ok: true, outcome },
          hold: this.agentHoldSnapshot(session),
        }
      } catch (error) {
        if (error instanceof ControlWait) {
          if (error.reason === 'asking') {
            return {
              content: [
                {
                  type: 'text',
                  text: 'The user is still doing that step. Call computer_screen_act with action="ask_user" again to keep waiting.',
                },
              ],
              structuredContent: { waiting: true },
              hold: this.agentHoldSnapshot(session),
            }
          }
          if (error.reason === 'stopped' || this.stoppedAgentKeys.has(key)) {
            return agentStoppedFailure()
          }
          return (
            this.checkAgentCallAllowed(key, isCrossHost, hostLabel) ??
            agentFailure('unavailable', `Remote Desktop session on “${hostLabel}” ended.`)
          )
        }
        return agentFailure('failed', error instanceof Error ? error.message : String(error))
      }
    }

    // Wait cleanly if the user clicked Take over (or a human viewer took control).
    let endControl: () => void
    try {
      endControl = await this.agentControls.begin(key, {
        deadline: Date.now() + CONTROL_WAIT_MS,
      })
    } catch (error) {
      if (error instanceof ControlWait) {
        if (error.reason === 'held') {
          return {
            content: [
              {
                type: 'text',
                text: `The user is still holding “${hostLabel}”. Wait until they hand it back, or call again to keep waiting.`,
              },
            ],
            structuredContent: { waiting: true },
            hold: this.agentHoldSnapshot(session),
          }
        }
        if (error.reason === 'stopped' || this.stoppedAgentKeys.has(key)) {
          return agentStoppedFailure()
        }
        return (
          this.checkAgentCallAllowed(key, isCrossHost, hostLabel) ??
          agentFailure('unavailable', `Remote Desktop session on “${hostLabel}” ended.`)
        )
      }
      return agentFailure('failed', error instanceof Error ? error.message : String(error))
    }

    try {
      if (this.stoppedAgentKeys.has(key)) return agentStoppedFailure()
      if (this.deps.getComputerUseEnabled?.() === false) {
        return agentFailure('unavailable', `Computer use was turned off on “${hostLabel}”.`)
      }
      if (isCrossHost && this.deps.getAllowRemoteAgentAutomation?.() !== true) {
        return agentFailure(
          'unavailable',
          `Remote Agent automation was turned off on “${hostLabel}”.`,
        )
      }
      if (!this.deps.getSettings().enabled) {
        return agentFailure('unavailable', `Remote Desktop was turned off on “${hostLabel}”.`)
      }
      if (viewer.closing || this.viewers.get(viewer.viewerId) !== viewer) {
        return agentFailure('unavailable', `Remote Desktop session on “${hostLabel}” ended.`)
      }

      if (parsed.tool === 'computer_screen_snapshot') {
        session.lastAction = 'read'
        const frame = await this.captureAgentJpegFrame(session, viewer)
        const displays = this.pluginState.displays.map((d) => ({
          index: d.index,
          name: d.name,
          width: d.width,
          height: d.height,
          primary: d.primary,
        }))
        const base64 = Buffer.from(frame.payload).toString('base64')
        const summary =
          `Captured display ${frame.displayIndex} (${frame.width}×${frame.height}) on “${hostLabel}”. ` +
          `Use normalized coordinates in [0, 1] with computer_screen_act.`
        return {
          content: [
            { type: 'text', text: summary },
            { type: 'image', data: base64, mimeType: 'image/jpeg' },
          ],
          structuredContent: {
            display_index: frame.displayIndex,
            width: frame.width,
            height: frame.height,
            coord_space: 'normalized_0_to_1',
            displays,
          },
          hold: this.agentHoldSnapshot(session),
        }
      }

      // An action needs active single-controller ownership.
      await this.reacquireAgentControlIfFree(viewer)
      if (viewer.mode !== 'control') {
        const active = this.activeControllerInfo()
        return agentFailure(
          'busy',
          `${active?.deviceName ?? 'A human viewer'} currently holds control of “${hostLabel}”.`,
          this.agentHoldSnapshot(session),
        )
      }

      session.lastAction = 'act'
      session.lastAct = {
        seq: ++session.actSeq,
        kind: parsed.actKind,
        x: parsed.actPoint?.x ?? null,
        y: parsed.actPoint?.y ?? null,
      }
      for (const event of parsed.events) {
        this.announcePointerInput(viewer, event)
        await viewer.pluginStreams.sendControl({ type: 'input', event })
      }

      const content: RemoteComputerCallResult['content'] = [
        {
          type: 'text',
          text: `Executed ${parsed.action} on display ${viewer.displayIndex} of “${hostLabel}”.`,
        },
      ]
      const structured: Record<string, unknown> = {
        ok: true,
        action: parsed.action,
        display_index: viewer.displayIndex,
      }
      if (parsed.includeScreenshot) {
        const frame = await this.captureAgentJpegFrame(session, viewer)
        content.push({
          type: 'image',
          data: Buffer.from(frame.payload).toString('base64'),
          mimeType: 'image/jpeg',
        })
        structured.width = frame.width
        structured.height = frame.height
      }
      return {
        content,
        structuredContent: structured,
        hold: this.agentHoldSnapshot(session),
      }
    } catch (error) {
      const disallowed = this.checkAgentCallAllowed(key, isCrossHost, hostLabel)
      if (disallowed) return disallowed
      return agentFailure(
        'failed',
        `Remote Desktop screen action failed on “${hostLabel}”: ${
          error instanceof Error ? error.message : String(error)
        }`,
        this.agentHoldSnapshot(session),
      )
    } finally {
      endControl()
      this.touchAgentIdleTimer(session)
    }
  }

  /**
   * Handles Take over / Hand back (or Done) / Stop / Release for a `caller.kind = 'agent'` vision
   * session, called either from the local host or over HostBridge from the calling computer.
   */
  handleAgentControl(
    deviceId: string,
    sourceSessionId: string,
    action: RemoteComputerControlAction,
  ): RemoteComputerHoldSnapshot | null {
    const key = agentSessionKey(deviceId, sourceSessionId)
    const session = this.agentSessions.get(key)
    const viewer = session ? this.viewers.get(session.viewerId) : undefined

    if (action === 'release') {
      this.stoppedAgentKeys.delete(key)
      this.stoppedAgentTurns.delete(key)
      this.agentLastTurnId.delete(key)
      this.agentControls.forget(key)
      const inFlight = this.agentOpenInFlight.get(key)
      if (inFlight) {
        inFlight.aborted = 'released'
        this.agentOpenInFlight.delete(key)
      }
      if (viewer) {
        void this.closeViewer(viewer, 'host_disconnected', false)
      } else if (session) {
        this.cleanupAgentSession(session, 'Agent session released.')
      }
      return null
    }

    if (action === 'stop') {
      this.stoppedAgentKeys.add(key)
      this.stoppedAgentTurns.set(key, this.agentLastTurnId.get(key) ?? null)
      this.agentControls.turnEnded(key)
      const inFlight = this.agentOpenInFlight.get(key)
      if (inFlight) {
        inFlight.aborted = 'stopped'
        this.agentOpenInFlight.delete(key)
      }
      if (viewer) {
        void this.closeViewer(viewer, 'kicked_by_owner', false)
      } else if (session) {
        this.cleanupAgentSession(session, 'Stopped by user.')
      }
      return null
    }

    if (!session || !viewer || viewer.closing) return null

    if (action === 'take-over') {
      this.agentControls.takeOver(key)
      void this.demoteAgentViewerToView(viewer)
      return this.agentHoldSnapshot(session)
    }

    // 'hand-back' also settles an active 'asks' step as 'done'.
    const currentState = this.agentControls.state(key)
    if (currentState.kind === 'asks') {
      this.agentControls.answer(key, 'done')
    } else {
      this.agentControls.handBack(key)
    }
    // If the same calling device currently holds human control while handing back, demote it cleanly.
    if (this.activeControllerId && this.activeControllerId !== viewer.viewerId) {
      const currentHuman = this.viewers.get(this.activeControllerId)
      if (
        currentHuman &&
        currentHuman.caller.kind !== 'agent' &&
        (deviceId === 'local' || currentHuman.caller.deviceId === deviceId)
      ) {
        void this.handleSetMode(currentHuman, 'view').then(() =>
          this.reacquireAgentControlIfFree(viewer),
        )
      }
    } else {
      void this.reacquireAgentControlIfFree(viewer)
    }
    return this.agentHoldSnapshot(session)
  }

  /** Releases any active `caller.kind = 'agent'` vision sessions belonging to a disconnected peer. */
  releaseAgentDevice(deviceId: string): void {
    const targets = new Map<string, { deviceId: string; sourceSessionId: string }>()
    for (const session of this.agentSessions.values()) {
      if (session.deviceId !== deviceId) continue
      targets.set(session.key, {
        deviceId: session.deviceId,
        sourceSessionId: session.sourceSessionId,
      })
    }
    for (const entry of this.agentOpenInFlight.values()) {
      if (entry.deviceId !== deviceId) continue
      targets.set(entry.key, {
        deviceId: entry.deviceId,
        sourceSessionId: entry.sourceSessionId,
      })
    }
    for (const target of targets.values()) {
      this.handleAgentControl(target.deviceId, target.sourceSessionId, 'release')
    }
    const prefix = `${deviceId}:`
    for (const key of [...this.stoppedAgentKeys]) {
      if (key.startsWith(prefix)) this.stoppedAgentKeys.delete(key)
    }
    for (const map of [this.stoppedAgentTurns, this.agentLastTurnId]) {
      for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key)
    }
  }

  /** Connects a local desktop renderer window port (raw `Uint8Array` frames, full local access). */
  connectLocalPort(port: PortChannel): void {
    this.attachPort(port, {
      kind: 'local',
      deviceId: 'local',
      deviceName: 'This computer',
      via: 'local',
      role: 'owner',
    })
  }

  /** Connects a paired remote device port (forwarded from `remote-host` utility process). */
  connectRemotePort(caller: Omit<RemoteDesktopCaller, 'kind'>, port: PortChannel): void {
    this.attachPort(port, {
      ...caller,
      kind: 'remote',
    })
  }

  /**
   * Registers `sh.kettu.remote-desktop` channels (`rd/control` and `rd/video`) directly on a
   * `DataLaneRouter` so Data Lane clients stream raw 24-byte-header video packets with zero base64.
   */
  registerDataLane(router: DataLaneRouter): () => void {
    const offControl = router.registerPlugin(
      REMOTE_DESKTOP_ID,
      REMOTE_DESKTOP_CONTROL_CHANNEL,
      (req) => this.handleIncomingLaneRequest(req, REMOTE_DESKTOP_CONTROL_CHANNEL),
    )
    const offVideo = router.registerPlugin(REMOTE_DESKTOP_ID, REMOTE_DESKTOP_VIDEO_CHANNEL, (req) =>
      this.handleIncomingLaneRequest(req, REMOTE_DESKTOP_VIDEO_CHANNEL),
    )
    return () => {
      offControl()
      offVideo()
    }
  }

  /**
   * Accepts a cross-process binary Data Lane bridge port from `remote-host` (raw `Uint8Array`,
   * zero base64). Answers `{ type: 'lane.ack', ok: true }` or `{ type: 'lane.ack', ok: false, error }`.
   */
  connectDataLanePort(
    caller: Omit<RemoteDesktopCaller, 'kind'>,
    channel: string,
    meta: Record<string, unknown> | undefined,
    port: PortChannel<RemoteDesktopLanePortMessage>,
  ): void {
    if (channel !== REMOTE_DESKTOP_CONTROL_CHANNEL && channel !== REMOTE_DESKTOP_VIDEO_CHANNEL) {
      port.send({
        type: 'lane.ack',
        ok: false,
        error: {
          code: 'invalid_params',
          message: `Unsupported remote desktop lane channel: ${channel}`,
        },
      })
      port.close()
      return
    }

    const fullCaller: RemoteDesktopCaller = { ...caller, kind: 'remote' }
    const dataListeners = new Set<(chunk: Uint8Array) => void>()
    const closeListeners = new Set<() => void>()
    let closed = false
    let handshakeAckSent = false
    let reportedBufferedBytes = 0

    const notifyClosed = (): void => {
      if (closed) return
      closed = true
      dataListeners.clear()
      const listeners = [...closeListeners]
      closeListeners.clear()
      for (const listener of listeners) listener()
    }

    const sink: DataLaneOutputSink = {
      write: async (data) => {
        if (closed) return
        port.send({ type: 'lane.data', data })
      },
      close: (error) => {
        if (closed) return
        closed = true
        dataListeners.clear()
        closeListeners.clear()
        port.send({ type: 'lane.close', ...(error ? { error } : {}) })
        port.close()
      },
      bufferedBytes: () => reportedBufferedBytes,
    }

    port.onMessage((raw) => {
      if (closed || !raw || typeof raw !== 'object') return
      const msg = raw as RemoteDesktopLanePortMessage
      if (msg.type === 'lane.data' && msg.data instanceof Uint8Array) {
        for (const listener of [...dataListeners]) listener(msg.data)
      } else if (
        msg.type === 'lane.backpressure' &&
        typeof msg.bufferedBytes === 'number' &&
        Number.isFinite(msg.bufferedBytes) &&
        msg.bufferedBytes >= 0
      ) {
        reportedBufferedBytes = msg.bufferedBytes
      } else if (msg.type === 'lane.end' || msg.type === 'lane.close') {
        notifyClosed()
      }
    })
    port.onClose(() => {
      notifyClosed()
    })

    void this.attachDataLane(
      fullCaller,
      channel,
      meta,
      sink,
      (listener) => {
        if (closed) return
        dataListeners.add(listener)
      },
      (listener) => {
        if (closed) {
          listener()
          return
        }
        closeListeners.add(listener)
      },
      () => handshakeAckSent,
    ).then(
      (attached) => {
        if (!closed) {
          handshakeAckSent = true
          port.send({ type: 'lane.ack', ok: true })
          attached.onAccepted()
        } else if (
          attached.created &&
          attached.viewer.portEntry === null &&
          !attached.viewer.closing
        ) {
          void this.closeViewer(attached.viewer, 'host_disconnected', false, {
            allowAutoLock: false,
          })
        }
      },
      (error) => {
        const portErr = toPortError(error)
        if (!closed) {
          closed = true
          dataListeners.clear()
          closeListeners.clear()
          port.send({ type: 'lane.ack', ok: false, error: portErr })
          port.close()
        }
      },
    )
  }

  /**
   * Demotes the active controller to read-only `'view'` mode (triggered by the host top-of-screen
   * indicator pill's "Read-only" button).
   */
  async demoteActiveControllerToReadOnly(): Promise<void> {
    if (!this.activeControllerId) return
    const controller = this.viewers.get(this.activeControllerId)
    this.activeControllerId = null
    if (controller) {
      controller.mode = 'view'
      const agentSession = this.agentByViewerId.get(controller.viewerId)
      if (agentSession) {
        this.agentControls.takeOver(agentSession.key)
      }
      await this.releaseLegacyTrackedKeys(controller)
      await controller.pluginStreams
        .sendControl({ type: 'session.setMode', mode: 'view' })
        .catch(() => {})
    }
    if (this.activeControllerId === null) {
      this.notifyControllerChanged()
    }
    this.syncIndicator()
    this.broadcastStatus()
  }

  /** Immediately disconnects all active remote desktop viewers and stops capture. */
  async disconnectAll(reason: RemoteDesktopCloseReason = 'host_disconnected'): Promise<void> {
    const active = [...this.viewers.values()]
    const hadRemoteController = active.some(
      (v) => v.mode === 'control' && v.caller.via !== 'local' && v.caller.kind !== 'agent',
    )
    this.activeControllerId = null
    this.viewers.clear()
    this.screenLock.left()

    const isUserStop = reason === 'kicked_by_owner' || reason === 'host_disconnected'

    for (const entry of [...this.agentOpenInFlight.values()]) {
      this.agentOpenInFlight.delete(entry.key)
      if (isUserStop) {
        entry.aborted = 'stopped'
        this.stoppedAgentKeys.add(entry.key)
        this.stoppedAgentTurns.set(entry.key, this.agentLastTurnId.get(entry.key) ?? null)
        this.agentControls.turnEnded(entry.key)
      } else {
        entry.aborted = reason === 'disabled' ? 'disabled' : 'disconnected'
        this.agentControls.forget(entry.key)
      }
    }

    for (const session of [...this.agentSessions.values()]) {
      if (isUserStop) {
        this.stoppedAgentKeys.add(session.key)
        this.stoppedAgentTurns.set(session.key, this.agentLastTurnId.get(session.key) ?? null)
        this.agentControls.turnEnded(session.key)
      } else {
        this.agentControls.forget(session.key)
      }
      this.cleanupAgentSession(session, `Remote Desktop closed: ${reason}`)
    }

    for (const viewer of active) {
      viewer.closing = true
      await this.releaseLegacyTrackedKeys(viewer)
      this.emitToViewer(viewer, {
        type: 'remoteDesktop.closed',
        viewerId: viewer.viewerId,
        reason,
      })
      viewer.portEntry?.viewerIds.delete(viewer.viewerId)
      viewer.dataLaneVideo?.close({ code: 'unavailable', message: `Closed: ${reason}` })
      viewer.dataLaneControl?.close({ code: 'unavailable', message: `Closed: ${reason}` })
      await viewer.pluginStreams.close().catch(() => {})
    }

    await this.bridge.disconnectAll().catch(() => {})
    this.syncDisplaySleepBlocker()
    this.syncIndicator()
    this.broadcastStatus()

    if (hadRemoteController && this.deps.getSettings().autoLockOnDisconnect) {
      await Promise.resolve(this.lockScreen()).catch(() => {})
    }
  }

  /** Disposes all active viewers and stops the underlying helper process. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.probeEpoch++
    this.initialProbeInFlight = null
    this.displayWakeInFlight = null
    this.clearNoActiveDisplayTimer()
    await this.disconnectAll('plugin_stopped')
    this.syncDisplaySleepBlocker()
    this.unsubBridgeState?.()
    this.unsubBridgeRunState?.()
    if (this.ownsBridge && this.bridge instanceof LocalRemoteDesktopPluginBridge) {
      await this.bridge.dispose()
    } else {
      await this.bridge.stop()
    }
    for (const entry of [...this.ports]) {
      this.ports.delete(entry)
      entry.port.close()
    }
  }

  /** Executes a single RPC call directly (also convenient for unit testing). */
  async handleRequest(
    caller: RemoteDesktopCaller,
    method: string,
    params: unknown,
    portEntry: ClientPortEntry | null = null,
  ): Promise<unknown> {
    this.assertAuthorizedCaller(caller)

    if (caller.kind !== 'local' && isRemoteDesktopLocalMethod(method)) {
      throw new PortRequestError({
        code: 'forbidden',
        message: `Method "${method}" is only allowed locally on the host computer`,
      })
    }

    switch (method) {
      case 'remoteDesktop.status': {
        const changed = await this.ensureInitialStatusProbed()
        if (changed) this.broadcastStatus()
        return this.getStatus()
      }

      case 'remoteDesktop.probePermissions':
        return this.handleProbePermissions()

      case 'remoteDesktop.requestPermission': {
        const record = asRecord(params)
        if (!isRemoteDesktopPermissionKind(record.permission)) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"permission" must be "screenRecording" or "accessibility"',
          })
        }
        return this.handleRequestPermission(record.permission)
      }

      case 'remoteDesktop.disconnectAll':
        await this.disconnectAll('host_disconnected')
        return { ok: true }

      case 'remoteDesktop.open':
        return this.handleOpen(
          caller,
          asRecord(params) as RemoteDesktopOpenParams,
          portEntry,
          undefined,
          portEntry ? () => !this.ports.has(portEntry) : undefined,
        )

      case 'remoteDesktop.close': {
        const viewerId = requireViewerId(asRecord(params))
        const viewer = this.requireOwnedViewer(caller, viewerId)
        await this.closeViewer(viewer, 'host_disconnected', false)
        return { ok: true }
      }

      case 'remoteDesktop.takeOver': {
        const viewerId = requireViewerId(asRecord(params))
        const viewer = this.requireOwnedViewer(caller, viewerId)
        return this.promoteToController(viewer)
      }

      case 'remoteDesktop.setMode': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        if (!isRemoteDesktopMode(record.mode)) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"mode" must be "control" or "view"',
          })
        }
        const viewer = this.requireOwnedViewer(caller, viewerId)
        return this.handleSetMode(viewer, record.mode)
      }

      case 'remoteDesktop.selectDisplay': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        const displayIndex = record.displayIndex
        if (
          typeof displayIndex !== 'number' ||
          !Number.isInteger(displayIndex) ||
          displayIndex < 0
        ) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"displayIndex" must be a non-negative integer',
          })
        }
        const viewer = this.requireOwnedViewer(caller, viewerId)
        return this.handleSelectDisplay(viewer, displayIndex)
      }

      case 'remoteDesktop.setQuality': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        if (!isRemoteDesktopQuality(record.quality)) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"quality" must be "auto", "smooth", "crisp", or "native"',
          })
        }
        const viewer = this.requireOwnedViewer(caller, viewerId)
        viewer.quality = record.quality
        await viewer.pluginStreams.sendControl({
          type: 'session.setQuality',
          quality: record.quality,
        })
        return { quality: viewer.quality }
      }

      case 'remoteDesktop.pause': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        if (typeof record.paused !== 'boolean') {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"paused" must be a boolean',
          })
        }
        const viewer = this.requireOwnedViewer(caller, viewerId)
        const wasPaused = viewer.paused
        const hadOtherUnpaused = this.hasActiveUnpausedViewer(viewer.viewerId)
        viewer.paused = record.paused
        this.syncDisplaySleepBlocker()
        if (record.paused && viewer.mode === 'control') {
          await this.releaseLegacyTrackedKeys(viewer)
        } else if (
          wasPaused &&
          !record.paused &&
          this.platform === 'darwin' &&
          (!hadOtherUnpaused || this.pluginState.displays.length === 0)
        ) {
          await this.ensureMacDisplaysAwake({ forceProbe: true })
        }
        await viewer.pluginStreams.sendControl({
          type: 'video.pause',
          paused: record.paused,
        })
        return { paused: viewer.paused }
      }

      case 'remoteDesktop.requestKeyframe': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        const viewer = this.requireOwnedViewer(caller, viewerId)
        viewer.needsConfigReplay = true
        viewer.inFlightSeqs = []
        viewer.waitingForKeyframe = false
        viewer.dataLaneWaitingForKeyframe = false
        if (!viewer.dataLaneVideo && viewer.lastConfigPacket !== null) {
          this.deliverRpcVideoPacket(viewer, viewer.lastConfigPacket)
        }
        await viewer.pluginStreams.sendControl({ type: 'video.requestKeyframe' }).catch(() => {})
        return { ok: true }
      }

      case 'remoteDesktop.ack': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        const seq = record.seq
        if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"seq" must be a non-negative integer',
          })
        }
        const decodeMs = record.decodeMs
        if (
          decodeMs !== undefined &&
          (typeof decodeMs !== 'number' || !Number.isFinite(decodeMs) || decodeMs < 0)
        ) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"decodeMs" must be a non-negative finite number',
          })
        }
        const recvAtUs = record.recvAtUs
        if (
          recvAtUs !== undefined &&
          (typeof recvAtUs !== 'number' || !Number.isFinite(recvAtUs) || recvAtUs < 0)
        ) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"recvAtUs" must be a non-negative finite number',
          })
        }
        const bytes = record.bytes
        if (
          bytes !== undefined &&
          (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 0)
        ) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"bytes" must be a non-negative integer',
          })
        }
        const viewer = this.requireOwnedViewer(caller, viewerId)
        this.handleAck(viewer, seq, {
          ...(recvAtUs !== undefined ? { recvAtUs } : {}),
          ...(bytes !== undefined ? { bytes } : {}),
          ...(decodeMs !== undefined ? { decodeMs } : {}),
        })
        return { ok: true }
      }

      case 'remoteDesktop.input': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        const viewer = this.requireOwnedViewer(caller, viewerId)
        const sanitized = sanitizeRemoteDesktopInputEvent(record.event)
        if (!sanitized) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: 'Invalid remote desktop input event',
          })
        }
        // Hard security invariant: read-only viewers can never inject input.
        if (viewer.mode !== 'control') {
          return { ok: true }
        }
        this.trackViewerInput(viewer, sanitized)
        await this.pauseAgentComputerUseIfNeeded()
        this.announcePointerInput(viewer, sanitized)
        this.drag.noteInput(sanitized)
        await viewer.pluginStreams.sendControl({ type: 'input', event: sanitized })
        return { ok: true }
      }

      case 'remoteDesktop.releaseAll': {
        const viewerId = requireViewerId(asRecord(params))
        const viewer = this.requireOwnedViewer(caller, viewerId)
        // Hard security invariant: read-only viewers cannot release the active controller's inputs.
        if (viewer.mode !== 'control') {
          return { ok: true }
        }
        await this.releaseViewerInputs(viewer)
        return { ok: true }
      }

      default:
        throw new PortRequestError({
          code: 'unknown_method',
          message: `Unknown remote desktop method "${method}"`,
        })
    }
  }

  private attachPort(port: PortChannel, caller: RemoteDesktopCaller): void {
    const entry: ClientPortEntry = { port, caller, viewerIds: new Set() }
    this.ports.add(entry)

    port.onMessage((raw) => {
      if (!raw || typeof raw !== 'object') return
      const msg = raw as Partial<ToPort>
      if (msg.type !== 'request' || typeof msg.id !== 'number' || typeof msg.method !== 'string') {
        return
      }
      const { id, method, params } = msg
      void this.handleRequest(caller, method, params, entry).then(
        (result) => {
          const openedViewer =
            method === 'remoteDesktop.open' &&
            result &&
            typeof result === 'object' &&
            typeof (result as { viewerId?: unknown }).viewerId === 'string'
              ? this.viewers.get((result as { viewerId: string }).viewerId)
              : undefined
          if (this.ports.has(entry)) {
            port.send({ type: 'response', id, result })
            if (openedViewer) this.flushViewerStart(openedViewer)
          } else if (openedViewer) {
            void this.closeViewer(openedViewer, 'host_disconnected', false, {
              allowAutoLock: false,
            })
          }
        },
        (error) => {
          if (this.ports.has(entry)) {
            port.send({ type: 'error', id, error: toPortError(error) })
          }
        },
      )
    })

    port.onClose(() => {
      this.ports.delete(entry)
      for (const viewerId of [...entry.viewerIds]) {
        const viewer = this.viewers.get(viewerId)
        if (viewer) {
          void this.closeViewer(viewer, 'host_disconnected', false)
        }
      }
    })
  }

  private async handleIncomingLaneRequest(
    request: IncomingLaneRequest,
    channel: typeof REMOTE_DESKTOP_CONTROL_CHANNEL | typeof REMOTE_DESKTOP_VIDEO_CHANNEL,
  ): Promise<void> {
    const blockedRdRelay =
      request.acceptVia !== undefined
        ? request.acceptVia === 'community-relay' || request.acceptVia === 'main-relay'
        : request.viaCommunityRelay === true ||
          request.viaMainRelay === true ||
          request.viaOfficialRelay === true
    if (blockedRdRelay) {
      request.reject(portError('restricted', 'remoteDesktop.officialRelayRestricted'))
      return
    }
    const caller: RemoteDesktopCaller = {
      kind: 'remote',
      deviceId: request.device.id,
      deviceName: request.device.name,
      via: request.acceptVia === 'p2p' ? 'p2p' : request.via,
      role: 'owner',
    }

    let acceptedStream: MuxStream | null = null
    let closed = false
    let handshakeComplete = false
    let attached: { viewer: ViewerRecord; created: boolean; onAccepted: () => void } | null = null
    const dataListeners = new Set<(chunk: Uint8Array) => void>()
    const closeListeners = new Set<() => void>()

    const notifyClosed = (): void => {
      if (closed) return
      closed = true
      dataListeners.clear()
      const listeners = [...closeListeners]
      closeListeners.clear()
      for (const listener of listeners) listener()
    }

    const sink: DataLaneOutputSink = {
      write: async (data) => {
        if (closed || !acceptedStream || acceptedStream.closed) return
        await acceptedStream.write(data)
      },
      close: (error) => {
        if (closed) return
        closed = true
        dataListeners.clear()
        closeListeners.clear()
        if (!acceptedStream || acceptedStream.closed) return
        void acceptedStream.cancel(error).catch(() => {})
      },
      bufferedBytes: () => request.bufferedBytes?.() ?? 0,
    }

    const rollbackAttached = async (): Promise<void> => {
      if (!attached) return
      const { viewer, created } = attached
      attached = null
      if (viewer.dataLaneControl === sink) {
        viewer.dataLaneControl = null
      }
      if (viewer.dataLaneVideo === sink) {
        viewer.dataLaneVideo = null
      }
      if (created && viewer.portEntry === null && !viewer.closing) {
        await this.closeViewer(viewer, 'host_disconnected', false, { allowAutoLock: false })
      }
    }

    try {
      attached = await this.attachDataLane(
        caller,
        channel,
        request.meta,
        sink,
        (listener) => {
          if (closed) return
          dataListeners.add(listener)
        },
        (listener) => {
          if (closed) {
            listener()
            return
          }
          closeListeners.add(listener)
        },
        () => handshakeComplete,
      )
      if (closed) {
        await rollbackAttached()
        request.reject({ code: 'unavailable', message: 'Remote Desktop data lane closed' })
        return
      }
      acceptedStream = request.accept({
        initWindow: channel === REMOTE_DESKTOP_VIDEO_CHANNEL ? 1_048_576 : 262_144,
      })
      if (acceptedStream.closed) {
        closed = true
        dataListeners.clear()
        closeListeners.clear()
        await rollbackAttached()
        return
      }
      handshakeComplete = true
      acceptedStream.onData((chunk) => {
        acceptedStream?.consume(chunk.byteLength)
        for (const listener of [...dataListeners]) listener(chunk)
      })
      acceptedStream.onClose(() => {
        notifyClosed()
      })
      attached.onAccepted()
    } catch (error) {
      closed = true
      dataListeners.clear()
      closeListeners.clear()
      await rollbackAttached()
      request.reject(toPortError(error))
    }
  }

  private async attachDataLane(
    caller: RemoteDesktopCaller,
    channel: typeof REMOTE_DESKTOP_CONTROL_CHANNEL | typeof REMOTE_DESKTOP_VIDEO_CHANNEL,
    meta: Record<string, unknown> | undefined,
    sink: DataLaneOutputSink,
    onData: (listener: (chunk: Uint8Array) => void) => void,
    onClose: (listener: () => void) => void,
    isHandshakeComplete?: () => boolean,
  ): Promise<{ viewer: ViewerRecord; created: boolean; onAccepted: () => void }> {
    this.assertAuthorizedCaller(caller)
    this.assertHostReadyForStreaming()

    // Register close tracking before any async handshake work so a disconnect during `handleOpen`
    // is never dropped.
    let laneClosed = false
    let onLaneClosed: (() => void) | null = null
    onClose(() => {
      if (laneClosed) return
      laneClosed = true
      onLaneClosed?.()
    })
    if (laneClosed) {
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Remote Desktop data lane closed before attach',
      })
    }

    const requestedViewerId =
      typeof meta?.viewerId === 'string' && meta.viewerId.trim() ? meta.viewerId.trim() : null

    if (channel === REMOTE_DESKTOP_VIDEO_CHANNEL) {
      if (!requestedViewerId) {
        throw new PortRequestError({
          code: 'invalid_params',
          message: 'rd/video stream requires meta.viewerId',
        })
      }
      const viewer = this.requireOwnedViewer(caller, requestedViewerId)
      onLaneClosed = () => {
        if (viewer.dataLaneVideo === sink) {
          viewer.dataLaneVideo = null
        }
      }
      // Attach the video sink only once accepted so cached avcC always precedes live frames.
      const onAccepted = (): void => {
        if (laneClosed || viewer.closing) return
        viewer.dataLaneVideo?.close()
        viewer.dataLaneVideo = sink
        viewer.dataLanePacketRemaining = 0
        viewer.dataLaneSkippingPacket = false
        viewer.dataLaneHeaderPending = EMPTY_U8
        viewer.dataLaneWaitingForKeyframe = false
        if (viewer.lastConfigPacket !== null) {
          void sink.write(encodeRemoteDesktopVideoFrame(viewer.lastConfigPacket)).catch(() => {})
        }
        void viewer.pluginStreams.sendControl({ type: 'video.requestKeyframe' }).catch(() => {})
      }
      return { viewer, created: false, onAccepted }
    }

    // `rd/control`: attach to an existing viewer if owned, or open a fresh standalone viewer session.
    let viewer = requestedViewerId ? this.viewers.get(requestedViewerId) : undefined
    let created = false
    if (viewer) {
      if (viewer.caller.deviceId !== caller.deviceId) {
        throw new PortRequestError({
          code: 'forbidden',
          message: 'Viewer belongs to another device',
        })
      }
    } else {
      const openParams: RemoteDesktopOpenParams = {
        mode: isRemoteDesktopMode(meta?.mode) ? meta.mode : 'control',
        takeOver: meta?.takeOver === true,
        quality: isRemoteDesktopQuality(meta?.quality) ? meta.quality : undefined,
        codec: isRemoteDesktopCodec(meta?.codec) ? meta.codec : 'h264',
        displayIndex:
          typeof meta?.displayIndex === 'number' && Number.isInteger(meta.displayIndex)
            ? meta.displayIndex
            : 0,
        ...(typeof meta?.mapPrimaryModifier === 'boolean'
          ? { mapPrimaryModifier: meta.mapPrimaryModifier }
          : {}),
        ...(typeof meta?.localCursor === 'boolean' ? { localCursor: meta.localCursor } : {}),
        clipboard: meta?.clipboard === true,
      }
      const opened = await this.handleOpen(
        caller,
        openParams,
        null,
        requestedViewerId ?? undefined,
        () => laneClosed,
      )
      viewer = this.viewers.get(opened.viewerId)
      if (!viewer) {
        throw new PortRequestError({ code: 'internal', message: 'Failed to create viewer' })
      }
      created = true
      if (laneClosed || viewer.closing) {
        if (!viewer.closing) {
          await this.closeViewer(viewer, 'host_disconnected', false, {
            allowAutoLock: false,
          })
        }
        throw new PortRequestError({
          code: 'unavailable',
          message: 'Remote Desktop data lane closed during handshake',
        })
      }
    }

    const controlDecoder = new RemoteDesktopControlDecoder()
    const targetViewer = viewer
    let accepted = false

    // Attach the control sink and emit initial `session.ready` once the stream is accepted so
    // `session.ready` is never dropped or overtaken by earlier control events.
    const onAccepted = (): void => {
      if (laneClosed || targetViewer.closing) return
      accepted = true
      targetViewer.dataLaneControl = sink
      const displays =
        this.pluginState.displays.length > 0
          ? structuredClone(this.pluginState.displays)
          : [
              {
                id: targetViewer.displayIndex,
                index: targetViewer.displayIndex,
                name: `Display ${targetViewer.displayIndex + 1}`,
                width: targetViewer.width,
                height: targetViewer.height,
                scaleFactor: 1,
                primary: targetViewer.displayIndex === 0,
              },
            ]
      this.sendDataLaneControl(targetViewer, {
        type: 'session.ready',
        viewerId: targetViewer.viewerId,
        mode: targetViewer.mode,
        displays,
        activeDisplayIndex: targetViewer.displayIndex,
        codec: targetViewer.codec,
        hardware: targetViewer.hardwareEncoder,
        width: targetViewer.width,
        height: targetViewer.height,
        activeController: this.activeControllerInfo(),
        agentOperator: this.currentAgentOperator(),
        clipboard: targetViewer.clipboard && this.sharesClipboard(),
      })
      this.syncClipboard()
    }

    onData((chunk) => {
      if (laneClosed || targetViewer.closing) return
      const decoded = controlDecoder.push(chunk)
      if (!decoded.ok) {
        this.log.warn(
          `Invalid rd/control packet from device ${caller.deviceId}: ${decoded.message}`,
        )
        return
      }
      for (const raw of decoded.messages) {
        if (!raw || typeof raw !== 'object') continue
        void this.handleDataLaneControlMessage(targetViewer, raw as Record<string, unknown>)
      }
    })

    onLaneClosed = () => {
      const wasActiveSink = targetViewer.dataLaneControl === sink
      if (wasActiveSink) {
        targetViewer.dataLaneControl = null
      }
      // Standalone Data Lane viewers close when their control lane drops.
      if (
        (wasActiveSink || (!accepted && created)) &&
        targetViewer.dataLaneControl === null &&
        targetViewer.portEntry === null &&
        !targetViewer.closing
      ) {
        void this.closeViewer(targetViewer, 'host_disconnected', false, {
          allowAutoLock: isHandshakeComplete ? isHandshakeComplete() : true,
        })
      }
    }

    return { viewer: targetViewer, created, onAccepted }
  }

  private async handleDataLaneControlMessage(
    viewer: ViewerRecord,
    msg: Record<string, unknown>,
  ): Promise<void> {
    const parsed = parseRemoteDesktopViewerControl(msg)
    if (!parsed) return

    switch (parsed.type) {
      case 'clipboard': {
        if (viewer.mode !== 'control' || !viewer.clipboard) return
        this.syncClipboard()
        const came = this.clipboard?.receive(parsed)
        if (!came) return
        const work = (this.clipboardWork ?? Promise.resolve())
          .then(() => this.handleClipboardText(viewer, came))
          .catch((error: unknown) => this.log.warn(`Could not paste: ${(error as Error).message}`))
        this.clipboardWork = work
        await work
        if (this.clipboardWork === work) this.clipboardWork = null
        break
      }
      case 'input': {
        if (this.clipboardWork) await this.clipboardWork
        if (viewer.mode !== 'control') return
        if (viewer.clipboard) this.clipboard?.noteInput(parsed.event)
        this.trackViewerInput(viewer, parsed.event)
        await this.pauseAgentComputerUseIfNeeded()
        this.announcePointerInput(viewer, parsed.event)
        this.drag.noteInput(parsed.event)
        await viewer.pluginStreams
          .sendControl({ type: 'input', event: parsed.event })
          .catch(() => {})
        break
      }
      case 'input.releaseAll': {
        if (viewer.mode !== 'control') return
        await this.releaseViewerInputs(viewer)
        break
      }
      case 'video.ack': {
        this.handleAck(viewer, parsed.seq, {
          ...(parsed.recvAtUs !== undefined ? { recvAtUs: parsed.recvAtUs } : {}),
          ...(parsed.bytes !== undefined ? { bytes: parsed.bytes } : {}),
          ...(parsed.decodeMs !== undefined ? { decodeMs: parsed.decodeMs } : {}),
        })
        break
      }
      case 'video.pause': {
        const wasPaused = viewer.paused
        const hadOtherUnpaused = this.hasActiveUnpausedViewer(viewer.viewerId)
        viewer.paused = parsed.paused
        this.syncDisplaySleepBlocker()
        this.syncClipboard()
        if (parsed.paused && viewer.mode === 'control') {
          await this.releaseLegacyTrackedKeys(viewer)
        } else if (
          wasPaused &&
          !parsed.paused &&
          this.platform === 'darwin' &&
          (!hadOtherUnpaused || this.pluginState.displays.length === 0)
        ) {
          await this.ensureMacDisplaysAwake({ forceProbe: true })
        }
        await viewer.pluginStreams
          .sendControl({ type: 'video.pause', paused: parsed.paused })
          .catch(() => {})
        break
      }
      case 'video.requestKeyframe': {
        viewer.needsConfigReplay = true
        viewer.dataLaneWaitingForKeyframe = false
        if (viewer.dataLaneVideo && viewer.lastConfigPacket !== null) {
          void viewer.dataLaneVideo
            .write(encodeRemoteDesktopVideoFrame(viewer.lastConfigPacket))
            .catch(() => {})
        }
        await viewer.pluginStreams.sendControl({ type: 'video.requestKeyframe' }).catch(() => {})
        break
      }
      case 'session.setQuality': {
        viewer.quality = parsed.quality
        await viewer.pluginStreams
          .sendControl({ type: 'session.setQuality', quality: parsed.quality })
          .catch(() => {})
        break
      }
      case 'session.selectDisplay': {
        await this.handleSelectDisplay(viewer, parsed.displayIndex).catch(() => {})
        break
      }
      case 'session.setMode': {
        await this.handleSetMode(viewer, parsed.mode).catch(() => {})
        break
      }
      case 'session.setLocalCursor': {
        await viewer.pluginStreams
          .sendControl({ type: 'session.setLocalCursor', localCursor: parsed.localCursor })
          .catch(() => {})
        break
      }
      case 'session.takeOver': {
        await this.promoteToController(viewer).catch(() => {})
        break
      }
      case 'session.ping': {
        this.sendDataLaneControl(viewer, {
          type: 'session.pong',
          id: parsed.id,
          sentAtMs: parsed.sentAtMs,
          hostTimeMs: Date.now(),
        })
        break
      }
    }
  }

  private async handleProbePermissions(): Promise<RemoteDesktopHostStatus> {
    if (!this.deps.supported) return this.getStatus()
    const { program } = this.deps
    if (!program || !this.isTurnedOn()) return this.getStatus()
    this.bridgeOps++
    try {
      await this.ensurePluginStarted(program)
      this.pluginState = await this.bridge.probe()
      this.hasProbedState = true
      if (this.platform === 'darwin') {
        const perms = this.effectivePermissions()
        if (
          perms.screenRecording &&
          perms.accessibility &&
          this.pluginState.displays.length === 0
        ) {
          await this.ensureMacDisplaysAwake({ forceProbe: false })
        }
      }
    } catch (error) {
      if (!this.isTurnedOn()) return this.getStatus()
      throw error
    } finally {
      this.bridgeOps--
      await this.stopBridgeIfIdle()
    }
    this.broadcastStatus()
    return this.getStatus()
  }

  private async handleRequestPermission(
    permission: 'screenRecording' | 'accessibility',
  ): Promise<RemoteDesktopHostStatus> {
    if (!this.deps.supported) {
      throw new PortRequestError({
        code: 'unsupported',
        message: 'Remote Desktop is not supported on this host',
      })
    }
    const { program } = this.deps
    if (!program) throw new PortRequestError({ code: 'unavailable', message: NO_PROGRAM_MESSAGE })
    this.assertTurnedOn()
    this.bridgeOps++
    let touchedBridge = false
    try {
      await this.ensurePluginStarted(program)
      touchedBridge = true
      this.pluginState = await this.bridge.requestPermission(permission)
      this.hasProbedState = true
    } finally {
      this.bridgeOps--
      if (touchedBridge) await this.stopBridgeIfIdle()
    }
    this.broadcastStatus()
    return this.getStatus()
  }

  private async handleOpen(
    caller: RemoteDesktopCaller,
    params: RemoteDesktopOpenParams,
    portEntry: ClientPortEntry | null,
    forcedViewerId?: string,
    isAborted?: () => boolean,
  ): Promise<RemoteDesktopOpenResult> {
    const abortIfClosed = (): void => {
      if (this.disposed || isAborted?.()) {
        throw new PortRequestError({
          code: 'unavailable',
          message: 'Remote Desktop connection closed during handshake',
        })
      }
    }

    abortIfClosed()
    const program = this.assertHostReadyForStreaming()
    const settings = this.deps.getSettings()
    const wasAlreadyRunning = this.bridge.runState.state === 'running'

    this.bridgeOps++
    let pluginStreams: RemoteDesktopPluginViewerStreams
    let viewerId: string
    let requestedMode: RemoteDesktopMode
    let quality: RemoteDesktopQuality
    let codec: RemoteDesktopCodec
    let mapPrimaryModifier: boolean
    let localCursor: boolean
    let displays: RemoteDesktopDisplay[]
    let activeDisplay: RemoteDesktopDisplay
    try {
      const pluginState = await this.ensurePluginStarted(program).catch((error: unknown) => {
        // Turned off meanwhile answers as when it was off from the start.
        this.assertHostReadyForStreaming()
        throw error
      })
      this.pluginState = pluginState
      abortIfClosed()

      const perms = this.effectivePermissions()
      if (this.platform === 'darwin' && (!perms.screenRecording || !perms.accessibility)) {
        throw new PortRequestError({
          code: 'forbidden',
          message:
            'Remote Desktop permissions (Screen Recording and Accessibility) are not granted on this computer',
        })
      }

      if (this.platform === 'darwin') {
        await this.ensureMacDisplaysAwake({
          forceProbe: wasAlreadyRunning && this.viewers.size === 0,
        })
        abortIfClosed()
        const freshPerms = this.effectivePermissions()
        if (!freshPerms.screenRecording || !freshPerms.accessibility) {
          throw new PortRequestError({
            code: 'forbidden',
            message:
              'Remote Desktop permissions (Screen Recording and Accessibility) are not granted on this computer',
          })
        }
      }

      requestedMode = isRemoteDesktopMode(params.mode) ? params.mode : 'control'
      quality = isRemoteDesktopQuality(params.quality) ? params.quality : settings.defaultQuality
      codec = isRemoteDesktopCodec(params.codec) ? params.codec : 'h264'
      mapPrimaryModifier =
        typeof params.mapPrimaryModifier === 'boolean'
          ? params.mapPrimaryModifier
          : settings.smartModifierMap
      localCursor = typeof params.localCursor === 'boolean' ? params.localCursor : true

      displays = this.pluginState.displays
      const requestedDisplay =
        typeof params.displayIndex === 'number' &&
        Number.isInteger(params.displayIndex) &&
        params.displayIndex >= 0
          ? params.displayIndex
          : 0
      activeDisplay = displays.find((d) => d.index === requestedDisplay) ??
        displays.find((d) => d.primary) ??
        displays[0] ?? {
          id: 0,
          index: 0,
          name: 'Primary Display',
          width: 1920,
          height: 1080,
          scaleFactor: 1,
          primary: true,
        }

      viewerId = forcedViewerId ?? `rd_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      if (this.viewers.has(viewerId)) {
        throw new PortRequestError({
          code: 'conflict',
          message: `Viewer ${viewerId} already exists`,
        })
      }

      this.openingViewers++
      try {
        pluginStreams = await this.bridge.openViewerStreams({
          viewerId,
          peerDeviceId: caller.deviceId,
          peerDeviceName: caller.deviceName,
          via: caller.via === 'p2p' ? 'direct' : caller.via,
        })
      } finally {
        this.openingViewers--
      }
    } finally {
      this.bridgeOps--
    }

    if (this.disposed || isAborted?.()) {
      await pluginStreams.close().catch(() => {})
      if (this.viewers.size === 0 && this.openingViewers === 0) {
        await this.bridge.disconnectAll().catch(() => {})
      }
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Remote Desktop connection closed during handshake',
      })
    }

    if (this.viewers.has(viewerId)) {
      await pluginStreams.close().catch(() => {})
      throw new PortRequestError({ code: 'conflict', message: `Viewer ${viewerId} already exists` })
    }

    // Enforce Single-Controller Mutex atomically.
    let grantedMode: RemoteDesktopMode = 'view'
    let demotedPrevious: ViewerRecord | null = null
    if (requestedMode === 'control') {
      if (this.activeControllerId === null) {
        grantedMode = 'control'
        this.activeControllerId = viewerId
      } else if (params.takeOver === true) {
        demotedPrevious = this.viewers.get(this.activeControllerId) ?? null
        grantedMode = 'control'
        this.activeControllerId = viewerId
      } else {
        grantedMode = 'view'
      }
    }

    const viewer: ViewerRecord = {
      viewerId,
      caller,
      portEntry,
      pluginStreams,
      videoDecoder: new RemoteDesktopVideoStreamDecoder(),
      mode: grantedMode,
      quality,
      codec,
      displayIndex: activeDisplay.index,
      mapPrimaryModifier,
      clipboard: params.clipboard === true,
      paused: false,
      width: activeDisplay.width,
      height: activeDisplay.height,
      hardwareEncoder: this.pluginState.hardwareEncoder,
      dataLaneVideo: null,
      dataLaneControl: null,
      inFlightSeqs: [],
      waitingForKeyframe: false,
      dataLanePacketRemaining: 0,
      dataLaneSkippingPacket: false,
      dataLaneHeaderPending: EMPTY_U8,
      dataLaneWaitingForKeyframe: false,
      lastConfigPacket: null,
      needsConfigReplay: true,
      lastDeliveredWasConfig: false,
      pendingStart: null,
      pressedKeys: new Set(),
      closing: false,
    }

    this.viewers.set(viewerId, viewer)
    portEntry?.viewerIds.add(viewerId)
    this.syncDisplaySleepBlocker()

    if (demotedPrevious) {
      demotedPrevious.mode = 'view'
      const demotedAgent = this.agentByViewerId.get(demotedPrevious.viewerId)
      if (demotedAgent) {
        this.agentControls.takeOver(demotedAgent.key)
      }
      await this.releaseLegacyTrackedKeys(demotedPrevious)
      await demotedPrevious.pluginStreams
        .sendControl({ type: 'session.setMode', mode: 'view' })
        .catch(() => {})
    }

    if (grantedMode === 'control') {
      await this.pauseAgentComputerUseIfNeeded()
    }

    if (this.disposed || isAborted?.() || viewer.closing) {
      await this.closeViewer(viewer, 'host_disconnected', false, { allowAutoLock: false })
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Remote Desktop connection closed during handshake',
      })
    }

    this.wirePluginStreams(viewer)

    const startMsg: RemoteDesktopHostToPluginControl = {
      type: 'session.start',
      viewerId,
      mode: grantedMode,
      quality,
      codec,
      displayIndex: activeDisplay.index,
      mapPrimaryModifier,
      localCursor,
      transportHint: transportHintFromVia(caller.via),
    }
    // Defer `session.start` until after the `remoteDesktop.open` RPC response is dispatched so the
    // initial `H264_CONFIG` + `H264_KEY` packets do not race ahead of the open reply.
    viewer.pendingStart = startMsg
    if (portEntry === null) {
      queueMicrotask(() => {
        if (this.disposed || isAborted?.()) return
        this.flushViewerStart(viewer)
      })
    }

    if (grantedMode === 'control' && this.activeControllerId === viewerId) {
      this.notifyControllerChanged(viewerId)
    }
    this.syncNoActiveDisplayNotice()
    this.syncIndicator()
    this.broadcastStatus()

    return {
      viewerId,
      mode: grantedMode,
      displays: structuredClone(displays.length > 0 ? displays : [activeDisplay]),
      activeDisplayIndex: activeDisplay.index,
      codec,
      hardwareEncoder: viewer.hardwareEncoder,
      width: viewer.width,
      height: viewer.height,
      activeController: this.activeControllerInfo(),
    }
  }

  private async promoteToController(
    viewer: ViewerRecord,
  ): Promise<{ mode: RemoteDesktopMode; activeController: RemoteDesktopControllerInfo | null }> {
    const stillController = (): boolean =>
      !viewer.closing &&
      this.viewers.get(viewer.viewerId) === viewer &&
      this.activeControllerId === viewer.viewerId
    const result = () => ({ mode: viewer.mode, activeController: this.activeControllerInfo() })
    if (viewer.closing || this.viewers.get(viewer.viewerId) !== viewer) return result()
    const previousId = this.activeControllerId
    if (previousId !== viewer.viewerId) {
      const previous = previousId ? this.viewers.get(previousId) : undefined
      this.activeControllerId = viewer.viewerId
      viewer.mode = 'control'

      if (previous) {
        previous.mode = 'view'
        const previousAgent = this.agentByViewerId.get(previous.viewerId)
        if (previousAgent) {
          this.agentControls.takeOver(previousAgent.key)
        }
        await this.releaseLegacyTrackedKeys(previous)
        if (
          !previous.closing &&
          this.viewers.get(previous.viewerId) === previous &&
          this.activeControllerId !== previous.viewerId
        ) {
          await previous.pluginStreams
            .sendControl({ type: 'session.setMode', mode: 'view' })
            .catch(() => {})
        }
      }

      if (!stillController()) return result()
      await viewer.pluginStreams
        .sendControl({ type: 'session.setMode', mode: 'control' })
        .catch(() => {})
      if (!stillController()) return result()
      this.notifyControllerChanged()

      await this.pauseAgentComputerUseIfNeeded()
      if (!stillController()) return result()
      this.syncIndicator()
      this.broadcastStatus()
    }

    return result()
  }

  private async handleSetMode(
    viewer: ViewerRecord,
    mode: RemoteDesktopMode,
  ): Promise<{ mode: RemoteDesktopMode; activeController: RemoteDesktopControllerInfo | null }> {
    if (viewer.closing || this.viewers.get(viewer.viewerId) !== viewer) {
      return { mode: viewer.mode, activeController: this.activeControllerInfo() }
    }
    if (mode === 'view') {
      const wasController = this.activeControllerId === viewer.viewerId
      if (wasController) {
        this.activeControllerId = null
      }
      if (viewer.mode !== 'view') {
        viewer.mode = 'view'
        await this.releaseLegacyTrackedKeys(viewer)
        if (
          !viewer.closing &&
          this.viewers.get(viewer.viewerId) === viewer &&
          viewer.mode === 'view'
        ) {
          await viewer.pluginStreams
            .sendControl({ type: 'session.setMode', mode: 'view' })
            .catch(() => {})
        }
        if (wasController) {
          if (this.activeControllerId === null) {
            this.notifyControllerChanged()
          }
        } else if (!viewer.closing) {
          this.emitToViewer(viewer, {
            type: 'remoteDesktop.modeChanged',
            viewerId: viewer.viewerId,
            mode: 'view',
            activeController: this.activeControllerInfo(),
          })
        }
        this.syncIndicator()
        this.broadcastStatus()
      }
      return { mode: 'view', activeController: this.activeControllerInfo() }
    }

    // Requesting `control` via `setMode` only succeeds when no other viewer holds control;
    // taking over from another controller requires explicit `remoteDesktop.takeOver`.
    if (this.activeControllerId === null || this.activeControllerId === viewer.viewerId) {
      return this.promoteToController(viewer)
    }

    return {
      mode: viewer.mode,
      activeController: this.activeControllerInfo(),
    }
  }

  private async handleSelectDisplay(
    viewer: ViewerRecord,
    displayIndex: number,
  ): Promise<{ activeDisplayIndex: number; display: RemoteDesktopDisplay }> {
    const displays = this.pluginState.displays
    const display = displays.find((d) => d.index === displayIndex) ?? {
      id: displayIndex,
      index: displayIndex,
      name: `Display ${displayIndex + 1}`,
      width: viewer.width,
      height: viewer.height,
      scaleFactor: 1,
      primary: displayIndex === 0,
    }
    viewer.displayIndex = display.index
    viewer.width = display.width
    viewer.height = display.height
    await viewer.pluginStreams.sendControl({
      type: 'session.selectDisplay',
      displayIndex: display.index,
    })
    return { activeDisplayIndex: display.index, display }
  }

  private handleAck(viewer: ViewerRecord, seq: number, metrics: VideoAckMetrics = {}): void {
    void viewer.pluginStreams
      .sendControl({
        type: 'video.ack',
        seq,
        ...(metrics.recvAtUs !== undefined ? { recvAtUs: metrics.recvAtUs } : {}),
        ...(metrics.bytes !== undefined ? { bytes: metrics.bytes } : {}),
        ...(metrics.decodeMs !== undefined ? { decodeMs: metrics.decodeMs } : {}),
      })
      .catch(() => {})

    // Release acknowledged frames (cumulative up to `seq`).
    viewer.inFlightSeqs = viewer.inFlightSeqs.filter((s) => s > seq)
    if (viewer.lastConfigPacket !== null && seq >= viewer.lastConfigPacket.seq) {
      viewer.needsConfigReplay = false
    }
  }

  private wirePluginStreams(viewer: ViewerRecord): void {
    viewer.pluginStreams.onControl((msg) => {
      if (viewer.closing) return
      switch (msg.type) {
        case 'session.ready':
          viewer.displayIndex = msg.activeDisplayIndex
          viewer.codec = msg.codec
          viewer.hardwareEncoder = msg.hardware
          viewer.width = msg.width
          viewer.height = msg.height
          if (msg.displays.length > 0) {
            this.pluginState = {
              ...this.pluginState,
              displays: structuredClone(msg.displays),
              hardwareEncoder: msg.hardware,
            }
          }
          this.sendDataLaneControl(viewer, {
            ...msg,
            mode: viewer.mode,
            activeController: this.activeControllerInfo(),
            agentOperator: this.currentAgentOperator(),
            clipboard: viewer.clipboard && this.sharesClipboard(),
          })
          // The helper is ready before it captures anything, so this holds with no picture too.
          void this.screenLock.connected(viewer)
          break

        case 'displays.changed':
          viewer.displayIndex = msg.activeDisplayIndex
          this.pluginState = {
            ...this.pluginState,
            displays: structuredClone(msg.displays),
          }
          this.emitToViewer(viewer, {
            type: 'remoteDesktop.displays',
            viewerId: viewer.viewerId,
            displays: msg.displays,
            activeDisplayIndex: msg.activeDisplayIndex,
          })
          this.sendDataLaneControl(viewer, msg)
          if (msg.displays.length > 0) viewer.noActiveDisplayNotified = false
          this.syncNoActiveDisplayNotice()
          break

        case 'cursor.state':
          this.emitToViewer(viewer, {
            type: 'remoteDesktop.cursor',
            viewerId: viewer.viewerId,
            x: msg.x,
            y: msg.y,
            visible: msg.visible,
            shape: msg.shape,
          })
          this.sendDataLaneControl(viewer, msg)
          break

        case 'notice':
          if (msg.code === 'permission_lost' && this.platform === 'darwin') {
            void this.handleMacPermissionLostNotice(viewer, msg.message)
          } else {
            this.emitNoticeToViewer(viewer, msg.code, msg.message)
          }
          break

        case 'session.stats': {
          const stats = {
            fps: msg.fps,
            bitrateBps: msg.bitrateBps,
            estimatedBandwidthBps: msg.estimatedBandwidthBps,
            width: msg.width,
            height: msg.height,
            rttMs: msg.rttMs,
            minRttMs: msg.minRttMs,
            queueDelayMs: msg.queueDelayMs,
            decodeMs: msg.decodeMs,
            inFlightFrames: msg.inFlightFrames,
            inFlightBytes: msg.inFlightBytes,
            droppedFrames: msg.droppedFrames,
            keyframesLastMinute: msg.keyframesLastMinute,
            idrReasons: msg.idrReasons,
            timing: msg.timing,
            hardware: msg.hardware,
            localCursor: msg.localCursor,
          }
          this.emitToViewer(viewer, {
            type: 'remoteDesktop.stats',
            viewerId: viewer.viewerId,
            stats,
          })
          this.sendDataLaneControl(viewer, msg)
          break
        }
      }
    })

    viewer.pluginStreams.onVideoBytes((chunk) => {
      if (viewer.closing) return
      // Fast path: raw 24-byte-header packets straight over Data Lane with zero base64.
      if (viewer.dataLaneVideo) {
        this.deliverDataLaneVideoBytes(viewer, chunk)
        return
      }

      const decoded = viewer.videoDecoder.push(chunk)
      if (!decoded.ok) {
        this.log.warn(
          `Invalid rd/video packet from the program for ${viewer.viewerId}: ${decoded.message}`,
        )
        return
      }
      for (const packet of decoded.packets) {
        const agentSession = this.agentByViewerId.get(viewer.viewerId)
        if (agentSession) {
          this.deliverAgentVideoPacket(agentSession, viewer, packet)
          continue
        }
        this.enqueueRpcVideoPacket(viewer, packet)
      }
    })

    viewer.pluginStreams.onClose(() => {
      if (!viewer.closing) {
        void this.closeViewer(viewer, 'plugin_stopped', true)
      }
    })
  }

  /**
   * Streams raw 24-byte-header `rd/video` chunks over the binary Data Lane with zero base64/JSON
   * wrapping. Inspects packet headers in-place so `avcC` configs are cached for replay and extreme
   * SCTP/transport backpressure drops only whole delta packets cleanly until the next IDR arrives.
   */
  private deliverDataLaneVideoBytes(viewer: ViewerRecord, chunk: Uint8Array): void {
    const sink = viewer.dataLaneVideo
    if (!sink || chunk.byteLength === 0) return

    let bytes = chunk
    if (viewer.dataLaneHeaderPending.byteLength > 0) {
      const merged = new Uint8Array(viewer.dataLaneHeaderPending.byteLength + chunk.byteLength)
      merged.set(viewer.dataLaneHeaderPending, 0)
      merged.set(chunk, viewer.dataLaneHeaderPending.byteLength)
      viewer.dataLaneHeaderPending = EMPTY_U8
      bytes = merged
    }

    let offset = 0
    let forwardStart = -1
    const flushForward = (end: number): void => {
      if (forwardStart >= 0 && end > forwardStart) {
        const slice =
          forwardStart === 0 && end === bytes.byteLength ? bytes : bytes.subarray(forwardStart, end)
        void sink.write(slice).catch(() => {})
      }
      forwardStart = -1
    }

    while (offset < bytes.byteLength) {
      if (viewer.dataLanePacketRemaining > 0) {
        const take = Math.min(viewer.dataLanePacketRemaining, bytes.byteLength - offset)
        if (!viewer.dataLaneSkippingPacket && forwardStart < 0) {
          forwardStart = offset
        }
        offset += take
        viewer.dataLanePacketRemaining -= take
        if (viewer.dataLanePacketRemaining === 0) {
          viewer.dataLaneSkippingPacket = false
        }
        continue
      }

      const remaining = bytes.byteLength - offset
      if (remaining < REMOTE_DESKTOP_VIDEO_HEADER_BYTES) {
        flushForward(offset)
        viewer.dataLaneHeaderPending = bytes.slice(offset)
        return
      }

      const version = bytes[offset]!
      const kind = byteToFrameKind(bytes[offset + 1]!)
      const view = new DataView(
        bytes.buffer,
        bytes.byteOffset + offset,
        REMOTE_DESKTOP_VIDEO_HEADER_BYTES,
      )
      const payloadLength = view.getUint32(20, false)
      if (
        version !== REMOTE_DESKTOP_VIDEO_PROTOCOL_VERSION ||
        !kind ||
        payloadLength > REMOTE_DESKTOP_MAX_VIDEO_PAYLOAD_BYTES
      ) {
        if (forwardStart < 0) forwardStart = offset
        flushForward(bytes.byteLength)
        return
      }

      const packetTotal = REMOTE_DESKTOP_VIDEO_HEADER_BYTES + payloadLength
      if (kind === 'config' && remaining >= packetTotal) {
        const parsed = decodeRemoteDesktopVideoFrame(bytes.subarray(offset, offset + packetTotal))
        if (parsed) viewer.lastConfigPacket = parsed
      }

      let skip = false
      if (kind === 'key' || kind === 'jpeg') {
        if (viewer.dataLaneWaitingForKeyframe) {
          viewer.dataLaneWaitingForKeyframe = false
          if (kind === 'key' && viewer.lastConfigPacket !== null) {
            flushForward(offset)
            void sink.write(encodeRemoteDesktopVideoFrame(viewer.lastConfigPacket)).catch(() => {})
          }
        }
      } else if (kind === 'delta') {
        if (viewer.dataLaneWaitingForKeyframe) {
          skip = true
        } else if ((sink.bufferedBytes?.() ?? 0) >= REMOTE_DESKTOP_SCTP_MAX_BUFFERED_BYTES) {
          flushForward(offset)
          viewer.dataLaneWaitingForKeyframe = true
          skip = true
          void viewer.pluginStreams.sendControl({ type: 'video.requestKeyframe' }).catch(() => {})
        }
      }

      if (skip) {
        flushForward(offset)
        if (remaining >= packetTotal) {
          offset += packetTotal
        } else {
          viewer.dataLanePacketRemaining = packetTotal - remaining
          viewer.dataLaneSkippingPacket = true
          offset = bytes.byteLength
        }
      } else {
        if (forwardStart < 0) forwardStart = offset
        if (remaining >= packetTotal) {
          offset += packetTotal
        } else {
          viewer.dataLanePacketRemaining = packetTotal - remaining
          viewer.dataLaneSkippingPacket = false
          offset = bytes.byteLength
        }
      }
    }

    flushForward(bytes.byteLength)
  }

  /**
   * Delivers encoded packets on the fallback RPC path without ever overwriting or dropping
   * intermediate P-frames mid-stream (pacing lives pre-encode in the program). Only as an extreme
   * runaway-queue safety net when unacknowledged frames exceed `REMOTE_DESKTOP_RUNAWAY_IN_FLIGHT_FRAMES`
   * does it drop deltas cleanly until the next IDR keyframe once.
   */
  private enqueueRpcVideoPacket(viewer: ViewerRecord, packet: RemoteDesktopVideoPacket): void {
    if (packet.kind === 'config') {
      viewer.lastConfigPacket = packet
      viewer.needsConfigReplay = true
      this.deliverRpcVideoPacket(viewer, packet)
      return
    }
    if (viewer.waitingForKeyframe) {
      if (packet.kind === 'delta') return
      viewer.waitingForKeyframe = false
      viewer.inFlightSeqs = []
      this.deliverRpcVideoPacket(viewer, packet)
      return
    }
    if (
      packet.kind === 'delta' &&
      viewer.inFlightSeqs.length >= REMOTE_DESKTOP_RUNAWAY_IN_FLIGHT_FRAMES
    ) {
      viewer.waitingForKeyframe = true
      viewer.needsConfigReplay = true
      void viewer.pluginStreams.sendControl({ type: 'video.requestKeyframe' }).catch(() => {})
      return
    }
    this.deliverRpcVideoPacket(viewer, packet)
  }

  private deliverRpcVideoPacket(viewer: ViewerRecord, packet: RemoteDesktopVideoPacket): void {
    if (packet.kind === 'config') {
      viewer.lastDeliveredWasConfig = true
      this.emitRpcVideoPacket(viewer, packet)
      return
    }
    if (
      packet.kind === 'key' &&
      viewer.needsConfigReplay &&
      viewer.lastConfigPacket !== null &&
      !viewer.lastDeliveredWasConfig &&
      packet.seq > viewer.lastConfigPacket.seq + 1
    ) {
      this.emitRpcVideoPacket(viewer, viewer.lastConfigPacket)
    }
    viewer.lastDeliveredWasConfig = false
    viewer.inFlightSeqs.push(packet.seq)
    this.emitRpcVideoPacket(viewer, packet)
  }

  private emitRpcVideoPacket(viewer: ViewerRecord, packet: RemoteDesktopVideoPacket): void {
    this.emitToViewer(viewer, {
      type: 'remoteDesktop.frame',
      viewerId: viewer.viewerId,
      kind: packet.kind,
      displayIndex: packet.displayIndex,
      seq: packet.seq,
      timestampUs: packet.timestampUs,
      width: packet.width,
      height: packet.height,
      cursorIncluded: packet.cursorIncluded,
      hardwareEncoded: packet.hardwareEncoded,
      data: packet.payload,
    })
  }

  private flushViewerStart(viewer: ViewerRecord): void {
    const startMsg = viewer.pendingStart
    if (!startMsg || viewer.closing || this.viewers.get(viewer.viewerId) !== viewer) return
    viewer.pendingStart = null
    void viewer.pluginStreams.sendControl(startMsg).catch(() => {
      if (!viewer.closing) {
        void this.closeViewer(viewer, 'plugin_stopped', true)
      }
    })
  }

  private async closeViewer(
    viewer: ViewerRecord,
    reason: RemoteDesktopCloseReason,
    emitClosedEvent: boolean,
    options?: { allowAutoLock?: boolean },
  ): Promise<void> {
    if (viewer.closing) return
    viewer.closing = true

    const wasController = this.activeControllerId === viewer.viewerId
    const wasRemoteController =
      wasController && viewer.caller.via !== 'local' && viewer.caller.kind !== 'agent'

    this.viewers.delete(viewer.viewerId)
    this.screenLock.left()
    const agentSession = this.agentByViewerId.get(viewer.viewerId)
    if (agentSession) {
      this.cleanupAgentSession(agentSession, `Remote Desktop viewer closed: ${reason}`)
    }
    viewer.portEntry?.viewerIds.delete(viewer.viewerId)
    if (wasController) {
      this.activeControllerId = null
    }

    if (emitClosedEvent) {
      this.emitToViewer(viewer, {
        type: 'remoteDesktop.closed',
        viewerId: viewer.viewerId,
        reason,
      })
    }

    viewer.dataLaneVideo?.close()
    viewer.dataLaneControl?.close()
    await this.releaseLegacyTrackedKeys(viewer)
    await viewer.pluginStreams.close().catch(() => {})

    if (this.viewers.size === 0 && this.openingViewers === 0) {
      await this.bridge.disconnectAll().catch(() => {})
    }

    if (wasController && this.activeControllerId === null) {
      this.notifyControllerChanged()
    }
    this.syncDisplaySleepBlocker()
    this.syncIndicator()
    this.broadcastStatus()

    if (
      options?.allowAutoLock !== false &&
      wasRemoteController &&
      this.activeControllerId === null &&
      this.deps.getSettings().autoLockOnDisconnect
    ) {
      await Promise.resolve(this.lockScreen()).catch(() => {})
    }
  }

  private assertAuthorizedCaller(caller: RemoteDesktopCaller): void {
    if (caller.role === 'bot') {
      throw new PortRequestError({
        code: 'forbidden',
        message: 'External bot sessions may not access Remote Desktop',
      })
    }
  }

  private assertHostReadyForStreaming(): string {
    if (!this.deps.supported) {
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Remote Desktop is not supported on this host',
      })
    }
    if (!this.deps.program) {
      throw new PortRequestError({ code: 'unavailable', message: NO_PROGRAM_MESSAGE })
    }
    if (!this.isTurnedOn()) {
      throw new PortRequestError({
        code: 'forbidden',
        message: 'Remote Desktop is disabled on this computer; enable it locally first',
      })
    }
    return this.deps.program
  }

  private requireOwnedViewer(caller: RemoteDesktopCaller, viewerId: string): ViewerRecord {
    const viewer = this.viewers.get(viewerId)
    if (!viewer) {
      throw new PortRequestError({
        code: 'not_found',
        message: `Remote Desktop viewer "${viewerId}" is not active`,
      })
    }
    if (caller.kind === 'remote' && viewer.caller.deviceId !== caller.deviceId) {
      throw new PortRequestError({
        code: 'forbidden',
        message: 'You may only control your own Remote Desktop viewer session',
      })
    }
    return viewer
  }

  private async ensureInitialStatusProbed(): Promise<boolean> {
    if (this.disposed || !this.deps.supported || this.hasProbedState) return false
    const { program } = this.deps
    if (!program || !this.isTurnedOn()) return false

    if (this.initialProbeInFlight) {
      return this.initialProbeInFlight
    }

    const epoch = this.probeEpoch
    const beforeJson = JSON.stringify(this.pluginState)
    const run = (async (): Promise<boolean> => {
      try {
        const startedState = await this.ensurePluginStarted(program)
        if (this.disposed || this.probeEpoch !== epoch) return false
        if (startedState.version === null) {
          const probedState = await this.bridge.probe()
          if (this.disposed || this.probeEpoch !== epoch) return false
          this.pluginState = probedState
        }
        this.hasProbedState = true
        return JSON.stringify(this.pluginState) !== beforeJson
      } catch (error) {
        this.log.warn(
          `Failed to probe initial Remote Desktop status: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
        return false
      } finally {
        if (this.probeEpoch === epoch) this.initialProbeInFlight = null
        await this.stopBridgeIfIdle()
      }
    })()
    this.initialProbeInFlight = run
    return run
  }

  /** Stops the helper after probing when no viewer or agent session needs it. */
  private async stopBridgeIfIdle(): Promise<void> {
    if (
      this.disposed ||
      this.viewers.size > 0 ||
      this.openingViewers > 0 ||
      this.bridgeOps > 0 ||
      this.agentSessions.size > 0 ||
      this.agentOpenInFlight.size > 0 ||
      this.displayWakeInFlight !== null ||
      this.bridge.runState.state === 'off'
    )
      return
    const stop = this.bridge.stop().catch(() => {})
    this.idleStopInFlight = stop
    try {
      await stop
    } finally {
      if (this.idleStopInFlight === stop) this.idleStopInFlight = null
    }
  }

  private isTurnedOn(): boolean {
    return this.deps.getSettings().enabled
  }

  private assertTurnedOn(): void {
    if (this.isTurnedOn()) return
    throw new PortRequestError({
      code: 'unavailable',
      message: 'Turn on Remote Desktop on this computer first',
    })
  }

  /** The only way to the program: it starts, and is used, only while Remote Desktop is on. */
  private async ensurePluginStarted(program: string): Promise<RemoteDesktopPluginState> {
    if (this.idleStopInFlight) await this.idleStopInFlight.catch(() => {})
    const epoch = this.probeEpoch
    const assertTurnedOn = (): void => this.assertTurnedOn()
    assertTurnedOn()
    const state = await this.bridge.ensureStarted(program, assertTurnedOn)
    assertTurnedOn()
    if (!this.disposed && this.probeEpoch === epoch) {
      this.pluginState = state
      if (state.version !== null) {
        this.hasProbedState = true
      }
    }
    return state
  }

  private effectivePermissions(): { screenRecording: boolean; accessibility: boolean } {
    if (this.platform !== 'darwin') {
      return { screenRecording: true, accessibility: true }
    }
    return { ...this.pluginState.permissions }
  }

  private activeControllerInfo(): RemoteDesktopControllerInfo | null {
    if (!this.activeControllerId) return null
    const viewer = this.viewers.get(this.activeControllerId)
    if (!viewer) return null
    return {
      viewerId: viewer.viewerId,
      deviceId: viewer.caller.deviceId,
      deviceName: viewer.caller.deviceName,
      via: viewer.caller.via,
      ...(viewer.caller.kind === 'agent'
        ? {
            callerKind: 'agent' as const,
            ...(viewer.caller.agent?.agentName ? { agentName: viewer.caller.agent.agentName } : {}),
            ...(viewer.caller.agent?.sourceHostName
              ? { sourceHostName: viewer.caller.agent.sourceHostName }
              : {}),
          }
        : {}),
    }
  }

  private checkAgentCallAllowed(
    key: string,
    isCrossHost: boolean,
    hostLabel: string,
  ): RemoteComputerCallResult | null {
    if (this.disposed) {
      return agentFailure('unavailable', 'Remote Desktop service is shutting down.')
    }
    if (this.stoppedAgentKeys.has(key)) {
      return agentStoppedFailure()
    }
    if (this.deps.getComputerUseEnabled?.() === false) {
      return agentFailure(
        'unavailable',
        `Computer use is turned off on “${hostLabel}”. Turn on Computer use on “${hostLabel}” in Settings › Permissions › Computer use first.`,
      )
    }
    if (isCrossHost && this.deps.getAllowRemoteAgentAutomation?.() !== true) {
      return agentFailure(
        'unavailable',
        `Remote Agent automation is turned off on “${hostLabel}”. Turn on “Allow paired computers’ Agents to automate this computer” locally on “${hostLabel}” in Settings › Permissions › Computer use or Remote Desktop.`,
      )
    }
    try {
      this.assertHostReadyForStreaming()
    } catch (error) {
      return agentFailure(
        'unavailable',
        error instanceof Error ? error.message : 'Remote Desktop is not ready on this computer.',
      )
    }
    return null
  }

  private checkAgentControlConflict(
    caller: RemoteComputerCaller,
    hostLabel: string,
    ownViewerId?: string,
  ): RemoteComputerCallResult | null {
    // Shared single-controller mutex: never steal control from an active human viewer or another Agent.
    if (this.activeControllerId !== null) {
      const active = this.viewers.get(this.activeControllerId)
      if (active && active.viewerId !== ownViewerId) {
        const holder =
          active.caller.kind === 'agent'
            ? `${active.caller.agent?.agentName ?? 'Another agent'} from ${
                active.caller.agent?.sourceHostName ?? active.caller.deviceName
              }`
            : active.caller.deviceName
        return agentFailure(
          'busy',
          `${holder} is currently controlling “${hostLabel}” via Remote Desktop.`,
        )
      }
    }
    // Also honor an active window-level Computer Use hold belonging to another session.
    const cuHold = this.deps.getComputerHold?.() ?? null
    if (
      cuHold &&
      !cuHold.targetHostName &&
      cuHold.sourceSessionId !== caller.sourceSessionId &&
      cuHold.sessionId !== caller.sourceSessionId
    ) {
      const holder = cuHold.sourceHostName
        ? `${cuHold.agentName} from ${cuHold.sourceHostName}`
        : cuHold.agentName
      return agentFailure('busy', `${holder} is currently using “${hostLabel}”.`)
    }
    return null
  }

  private async ensureAgentVisionSession(
    key: string,
    deviceId: string,
    caller: RemoteComputerCaller,
    requestedDisplay: number,
    hostLabel: string,
  ): Promise<AgentOpenOutcome> {
    const isCrossHost = deviceId !== 'local'

    // Coalesce concurrent opens for the same key until stream setup and initial pause settle.
    const inFlight = this.agentOpenInFlight.get(key)
    if (inFlight) {
      return inFlight.promise
    }

    const existingSession = this.agentSessions.get(key)
    const existingViewer = existingSession ? this.viewers.get(existingSession.viewerId) : undefined
    if (existingSession && existingViewer && !existingViewer.closing) {
      return { ok: true, session: existingSession, viewer: existingViewer }
    }
    if (existingSession && (!existingViewer || existingViewer.closing)) {
      this.cleanupAgentSession(existingSession, 'Stale Agent session cleaned up before reopen.')
    }

    const disallowed = this.checkAgentCallAllowed(key, isCrossHost, hostLabel)
    if (disallowed) return { ok: false, failure: disallowed }

    const conflict = this.checkAgentControlConflict(caller, hostLabel)
    if (conflict) return { ok: false, failure: conflict }

    let resolvePromise!: (outcome: AgentOpenOutcome) => void
    const promise = new Promise<AgentOpenOutcome>((resolve) => {
      resolvePromise = resolve
    })
    const entry: InFlightAgentOpen = {
      key,
      deviceId,
      sourceSessionId: caller.sourceSessionId,
      aborted: null,
      promise,
    }
    this.agentOpenInFlight.set(key, entry)

    void this.openAgentVisionSession(
      key,
      deviceId,
      caller,
      requestedDisplay,
      hostLabel,
      entry,
    ).then(
      (outcome) => {
        if (this.agentOpenInFlight.get(key) === entry) {
          this.agentOpenInFlight.delete(key)
        }
        resolvePromise(outcome)
      },
      (error) => {
        if (this.agentOpenInFlight.get(key) === entry) {
          this.agentOpenInFlight.delete(key)
        }
        resolvePromise({
          ok: false,
          failure: agentFailure(
            'failed',
            `Could not open Remote Desktop session on “${hostLabel}”: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        })
      },
    )

    return promise
  }

  private async openAgentVisionSession(
    key: string,
    deviceId: string,
    caller: RemoteComputerCaller,
    requestedDisplay: number,
    hostLabel: string,
    inFlight: InFlightAgentOpen,
  ): Promise<AgentOpenOutcome> {
    const isCrossHost = deviceId !== 'local'
    const abortFailure = (): RemoteComputerCallResult | null => {
      if (this.disposed) {
        return agentFailure('unavailable', 'Remote Desktop service is shutting down.')
      }
      if (inFlight.aborted === 'stopped' || this.stoppedAgentKeys.has(key)) {
        return agentStoppedFailure()
      }
      const disallowed = this.checkAgentCallAllowed(key, isCrossHost, hostLabel)
      if (disallowed) return disallowed
      if (
        inFlight.aborted === 'released' ||
        inFlight.aborted === 'disconnected' ||
        inFlight.aborted === 'disabled'
      ) {
        return agentFailure('unavailable', `Remote Desktop session on “${hostLabel}” ended.`)
      }
      return null
    }

    const displays = this.pluginState.displays
    const activeDisplay = displays.find((d) => d.index === requestedDisplay) ??
      displays.find((d) => d.primary) ??
      displays[0] ?? {
        id: 0,
        index: 0,
        name: 'Primary Display',
        width: 1920,
        height: 1080,
        scaleFactor: 1,
        primary: true,
      }

    const viewerId = `rd_agent_${randomUUID().replaceAll('-', '').slice(0, 14)}`
    const fullCaller: RemoteDesktopCaller = {
      kind: 'agent',
      deviceId,
      deviceName: caller.sourceHostName || 'Paired computer',
      via: deviceId === 'local' ? 'local' : 'direct',
      role: 'owner',
      agent: {
        agentId: caller.agentId,
        agentName: caller.agentName || 'Agent',
        sourceHostName: caller.sourceHostName || 'Paired computer',
        sourceSessionId: caller.sourceSessionId,
        sessionTitle: caller.sessionTitle,
      },
    }

    this.openingViewers++
    let pluginStreams: RemoteDesktopPluginViewerStreams
    try {
      pluginStreams = await this.bridge.openViewerStreams({
        viewerId,
        peerDeviceId: fullCaller.deviceId,
        peerDeviceName: fullCaller.deviceName,
        via: fullCaller.via === 'p2p' ? 'direct' : fullCaller.via,
      })
    } catch (error) {
      return {
        ok: false,
        failure:
          abortFailure() ??
          agentFailure(
            'failed',
            `Could not open Remote Desktop session on “${hostLabel}”: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
      }
    } finally {
      this.openingViewers--
    }

    const closeOrphanStreams = async (): Promise<void> => {
      await pluginStreams.close().catch(() => {})
      if (this.viewers.size === 0 && this.openingViewers === 0) {
        await this.bridge.disconnectAll().catch(() => {})
      }
    }

    const aborted = abortFailure()
    if (aborted) {
      await closeOrphanStreams()
      return { ok: false, failure: aborted }
    }

    // Re-check same-key session map so an already active viewer is never overwritten or leaked.
    const existingSession = this.agentSessions.get(key)
    const existingViewer = existingSession ? this.viewers.get(existingSession.viewerId) : undefined
    if (existingSession && existingViewer && !existingViewer.closing) {
      await closeOrphanStreams()
      return { ok: true, session: existingSession, viewer: existingViewer }
    }
    if (existingSession && (!existingViewer || existingViewer.closing)) {
      this.cleanupAgentSession(existingSession, 'Stale Agent session cleaned up before open.')
    }

    // Re-check single-controller mutex and local Computer Use hold atomically before claiming control.
    const conflict = this.checkAgentControlConflict(caller, hostLabel)
    if (conflict) {
      await closeOrphanStreams()
      return { ok: false, failure: conflict }
    }

    const freshPerms = this.effectivePermissions()
    if (this.platform === 'darwin' && (!freshPerms.screenRecording || !freshPerms.accessibility)) {
      await closeOrphanStreams()
      const missing: string[] = []
      if (!freshPerms.screenRecording) missing.push('Screen Recording')
      if (!freshPerms.accessibility) missing.push('Accessibility')
      return {
        ok: false,
        failure: agentFailure(
          'unavailable',
          `Remote Desktop on “${hostLabel}” needs ${missing.join(' and ')} permission. Grant it locally on “${hostLabel}” in System Settings first.`,
        ),
      }
    }

    const initialMode: RemoteDesktopMode = 'control'
    const viewer: ViewerRecord = {
      viewerId,
      caller: fullCaller,
      portEntry: null,
      pluginStreams,
      videoDecoder: new RemoteDesktopVideoStreamDecoder(),
      mode: initialMode,
      quality: 'crisp',
      codec: 'jpeg',
      displayIndex: activeDisplay.index,
      mapPrimaryModifier: false,
      clipboard: false,
      paused: true,
      width: activeDisplay.width,
      height: activeDisplay.height,
      hardwareEncoder: this.pluginState.hardwareEncoder,
      dataLaneVideo: null,
      dataLaneControl: null,
      inFlightSeqs: [],
      waitingForKeyframe: false,
      dataLanePacketRemaining: 0,
      dataLaneSkippingPacket: false,
      dataLaneHeaderPending: EMPTY_U8,
      dataLaneWaitingForKeyframe: false,
      lastConfigPacket: null,
      needsConfigReplay: false,
      lastDeliveredWasConfig: false,
      pendingStart: null,
      pressedKeys: new Set(),
      closing: false,
    }

    const session: AgentVisionSession = {
      key,
      deviceId,
      sourceSessionId: caller.sourceSessionId,
      viewerId,
      agentId: caller.agentId,
      agentName: caller.agentName || 'Agent',
      sourceHostName: caller.sourceHostName || 'Paired computer',
      sessionTitle: caller.sessionTitle || 'Untitled',
      lastAction: null,
      lastAct: null,
      actSeq: 0,
      idleTimer: null,
      frameWaiters: new Set(),
    }

    this.viewers.set(viewerId, viewer)
    if (initialMode === 'control') {
      this.activeControllerId = viewerId
    }
    this.agentSessions.set(key, session)
    this.agentByViewerId.set(viewerId, session)
    this.wirePluginStreams(viewer)

    try {
      await viewer.pluginStreams.sendControl({
        type: 'session.start',
        viewerId,
        mode: initialMode,
        quality: 'crisp',
        codec: 'jpeg',
        displayIndex: activeDisplay.index,
        mapPrimaryModifier: false,
        localCursor: false,
        transportHint: 'direct',
      })
    } catch (error) {
      await this.closeViewer(viewer, 'plugin_stopped', false, { allowAutoLock: false })
      return {
        ok: false,
        failure:
          abortFailure() ??
          agentFailure(
            'failed',
            `Could not start Remote Desktop session on “${hostLabel}”: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
      }
    }

    // Stay paused between on-demand snapshots so capture consumes zero idle CPU/bandwidth.
    if (!viewer.closing && this.viewers.get(viewerId) === viewer) {
      await viewer.pluginStreams.sendControl({ type: 'video.pause', paused: true }).catch(() => {})
    }

    const postStartAborted = abortFailure()
    if (
      postStartAborted ||
      viewer.closing ||
      this.viewers.get(viewerId) !== viewer ||
      this.agentSessions.get(key) !== session
    ) {
      if (!viewer.closing && this.viewers.get(viewerId) === viewer) {
        await this.closeViewer(viewer, 'host_disconnected', false, { allowAutoLock: false })
      }
      return {
        ok: false,
        failure:
          postStartAborted ??
          agentFailure('unavailable', `Remote Desktop session on “${hostLabel}” ended.`),
      }
    }

    if (initialMode === 'control' && this.activeControllerId === viewerId) {
      this.notifyControllerChanged(viewerId)
    }
    this.syncIndicator()
    this.broadcastStatus()
    return { ok: true, session, viewer }
  }

  private deliverAgentVideoPacket(
    session: AgentVisionSession,
    viewer: ViewerRecord,
    packet: RemoteDesktopVideoPacket,
  ): void {
    if (packet.kind !== 'jpeg') return
    this.handleAck(viewer, packet.seq, { bytes: packet.payload.byteLength })
    if (session.frameWaiters.size === 0) return
    const waiters = [...session.frameWaiters]
    session.frameWaiters.clear()
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve(packet)
    }
  }

  private async captureAgentJpegFrame(
    session: AgentVisionSession,
    viewer: ViewerRecord,
  ): Promise<RemoteDesktopVideoPacket> {
    const timeoutMs = this.deps.agentFrameTimeoutMs ?? DEFAULT_AGENT_FRAME_TIMEOUT_MS
    let waiter!: AgentFrameWaiter
    const framePromise = new Promise<RemoteDesktopVideoPacket>((resolve, reject) => {
      waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          session.frameWaiters.delete(waiter)
          reject(new Error('Timed out waiting for a Remote Desktop frame'))
        }, timeoutMs),
      }
      session.frameWaiters.add(waiter)
    })
    void framePromise.catch(() => {})

    viewer.paused = false
    this.syncDisplaySleepBlocker()
    try {
      await viewer.pluginStreams.sendControl({ type: 'video.pause', paused: false })
      await viewer.pluginStreams.sendControl({ type: 'video.requestKeyframe' })
      const packet = await framePromise
      if (packet.payload.byteLength > MAX_AGENT_SNAPSHOT_BYTES) {
        throw new Error('Captured screenshot exceeded the 3 MiB limit')
      }
      viewer.width = packet.width
      viewer.height = packet.height
      viewer.displayIndex = packet.displayIndex
      return packet
    } finally {
      clearTimeout(waiter.timer)
      session.frameWaiters.delete(waiter)
      if (session.frameWaiters.size === 0 && !viewer.paused) {
        viewer.paused = true
        this.syncDisplaySleepBlocker()
        if (!viewer.closing) {
          await viewer.pluginStreams
            .sendControl({ type: 'video.pause', paused: true })
            .catch(() => {})
        }
      }
    }
  }

  private async demoteAgentViewerToView(viewer: ViewerRecord): Promise<void> {
    const wasController = this.activeControllerId === viewer.viewerId
    if (wasController) {
      this.activeControllerId = null
    }
    if (viewer.mode !== 'view') {
      viewer.mode = 'view'
      await viewer.pluginStreams
        .sendControl({ type: 'session.setMode', mode: 'view' })
        .catch(() => {})
    }
    if (wasController && this.activeControllerId === null) {
      this.notifyControllerChanged()
    }
    this.syncIndicator()
    this.broadcastStatus()
  }

  private async reacquireAgentControlIfFree(viewer: ViewerRecord): Promise<void> {
    if (viewer.closing) return
    if (this.activeControllerId === null || this.activeControllerId === viewer.viewerId) {
      const changed = this.activeControllerId !== viewer.viewerId
      this.activeControllerId = viewer.viewerId
      if (viewer.mode !== 'control') {
        viewer.mode = 'control'
        await viewer.pluginStreams
          .sendControl({ type: 'session.setMode', mode: 'control' })
          .catch(() => {})
      }
      if (changed && this.activeControllerId === viewer.viewerId) {
        this.notifyControllerChanged()
      }
      this.syncIndicator()
      this.broadcastStatus()
    }
  }

  private touchAgentIdleTimer(session: AgentVisionSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    if (this.disposed || this.agentSessions.get(session.key) !== session) return
    const viewer = this.viewers.get(session.viewerId)
    if (!viewer || viewer.closing) return
    const idleMs = this.deps.agentIdleReleaseMs ?? DEFAULT_AGENT_IDLE_RELEASE_MS
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null
      if (this.agentSessions.get(session.key) !== session) return
      this.handleAgentControl(session.deviceId, session.sourceSessionId, 'release')
    }, idleMs)
  }

  private cleanupAgentSession(session: AgentVisionSession, reason: string): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    for (const waiter of [...session.frameWaiters]) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(reason))
    }
    session.frameWaiters.clear()
    if (this.agentSessions.get(session.key) === session) {
      this.agentSessions.delete(session.key)
    }
    if (this.agentByViewerId.get(session.viewerId) === session) {
      this.agentByViewerId.delete(session.viewerId)
    }
  }

  private displayLabel(displayIndex: number): string {
    const found = this.pluginState.displays.find((d) => d.index === displayIndex)
    return found?.name || `Display ${displayIndex + 1}`
  }

  private agentHoldSnapshot(session: AgentVisionSession): RemoteComputerHoldSnapshot | null {
    const viewer = this.viewers.get(session.viewerId)
    if (!viewer || viewer.closing) return null
    const state = this.agentControls.state(session.key)
    return {
      app: this.displayLabel(viewer.displayIndex),
      appPath: null,
      action: session.lastAction,
      control: state.kind === 'you' ? 'you' : 'agent',
      ask: state.kind === 'asks' ? state.ask : null,
      surface: 'screen',
      window: null,
      act: session.lastAct,
    }
  }

  private async pauseAgentComputerUseIfNeeded(): Promise<void> {
    const hold = this.deps.getComputerHold?.() ?? null
    if (!hold || hold.targetHostName || hold.control !== 'agent') return
    try {
      await this.deps.pauseComputerUse?.(hold.sessionId)
    } catch (error) {
      this.log.warn(
        `Failed to pause Computer Use session ${hold.sessionId} for remote desktop controller: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  private currentAgentOperator(): RemoteDesktopAgentOperator | null {
    const hold = this.deps.getComputerHold?.() ?? null
    if (hold && !hold.targetHostName && hold.control === 'agent') {
      return {
        sessionId: hold.sessionId,
        agentName: hold.agentName || 'Agent',
        ...(hold.sourceHostName ? { sourceHostName: hold.sourceHostName } : {}),
        ...(hold.sourceSessionId ? { sourceSessionId: hold.sourceSessionId } : {}),
      }
    }
    for (const session of this.agentSessions.values()) {
      const viewer = this.viewers.get(session.viewerId)
      if (!viewer || viewer.closing) continue
      const state = this.agentControls.state(session.key)
      if (state.kind === 'you') continue
      return {
        sessionId: session.key,
        agentName: session.agentName,
        ...(session.deviceId !== 'local'
          ? {
              sourceHostName: session.sourceHostName,
              sourceSessionId: session.sourceSessionId,
            }
          : {}),
      }
    }
    return null
  }

  private trackViewerInput(viewer: ViewerRecord, event: RemoteDesktopInputEvent): void {
    if (event.kind !== 'key') return
    if (event.action === 'down') {
      viewer.pressedKeys.add(event.code)
    } else if (event.action === 'up') {
      viewer.pressedKeys.delete(event.code)
    }
  }

  private announcePointerInput(viewer: ViewerRecord, event: RemoteDesktopInputEvent): void {
    if (event.kind === 'key' || event.kind === 'text') return
    const display = this.pluginState.displays.find((d) => d.index === viewer.displayIndex)
    this.deps.onPointerInput?.(event, display?.primary ?? viewer.displayIndex === 0)
  }

  private async releaseViewerInputs(viewer: ViewerRecord): Promise<void> {
    const tracked = [...viewer.pressedKeys].reverse()
    viewer.pressedKeys.clear()
    if (pluginSupportsRemoteDesktopInputReleaseAll(this.pluginState.version)) {
      await viewer.pluginStreams.sendControl({ type: 'input.releaseAll' }).catch(() => {})
      return
    }
    for (const code of tracked) {
      await viewer.pluginStreams
        .sendControl({
          type: 'input',
          event: { kind: 'key', code, action: 'up', modifiers: [] },
        })
        .catch(() => {})
    }
  }

  private async releaseLegacyTrackedKeys(viewer: ViewerRecord): Promise<void> {
    if (viewer.pressedKeys.size === 0) return
    const tracked = [...viewer.pressedKeys].reverse()
    viewer.pressedKeys.clear()
    // Newer programs (> 1.1.0) release tracked inputs automatically on mode change, pause, and close.
    if (pluginSupportsRemoteDesktopInputReleaseAll(this.pluginState.version)) {
      return
    }
    for (const code of tracked) {
      await viewer.pluginStreams
        .sendControl({
          type: 'input',
          event: { kind: 'key', code, action: 'up', modifiers: [] },
        })
        .catch(() => {})
    }
  }

  private hasActiveUnpausedViewer(excludeViewerId?: string): boolean {
    for (const viewer of this.viewers.values()) {
      if (excludeViewerId && viewer.viewerId === excludeViewerId) continue
      if (!viewer.closing && !viewer.paused) return true
    }
    return false
  }

  private syncDisplaySleepBlocker(): void {
    if (!this.displaySleepBlocker) return
    const shouldHold = !this.disposed && this.hasActiveUnpausedViewer()
    if (shouldHold) {
      if (this.displaySleepBlockerId === null) {
        try {
          this.displaySleepBlockerId = this.displaySleepBlocker.start()
        } catch {
          // Never fail viewer streaming if the OS power-save assertion cannot be acquired.
        }
      }
      return
    }
    if (this.displaySleepBlockerId !== null) {
      const id = this.displaySleepBlockerId
      this.displaySleepBlockerId = null
      try {
        if (!this.displaySleepBlocker.isStarted || this.displaySleepBlocker.isStarted(id)) {
          this.displaySleepBlocker.stop(id)
        }
      } catch {
        // Ignore power-save release failures during teardown.
      }
    }
  }

  /**
   * Ensures at least one macOS display is active before starting or resuming capture.
   * When permissions are granted and `rd.probe` reports 0 active displays, wakes sleeping displays
   * via user-activity assertion and performs bounded `rd.probe` retries without unlocking the Mac.
   */
  private async ensureMacDisplaysAwake(options: {
    forceProbe: boolean
  }): Promise<MacDisplayWakeResult> {
    if (this.platform !== 'darwin' || this.disposed) {
      return {
        displays: this.pluginState.displays,
        displayState: this.pluginState.displays.length > 0 ? 'active' : 'unknown',
      }
    }
    if (this.displayWakeInFlight) {
      return this.displayWakeInFlight
    }

    const epoch = this.probeEpoch
    const run = (async (): Promise<MacDisplayWakeResult> => {
      if (options.forceProbe) {
        const probed = await this.bridge.probe().catch(() => null)
        if (this.disposed || this.probeEpoch !== epoch) {
          return { displays: this.pluginState.displays, displayState: 'unknown' }
        }
        if (probed) {
          this.pluginState = probed
          this.hasProbedState = true
        }
      }

      const perms = this.effectivePermissions()
      if (!perms.screenRecording || !perms.accessibility) {
        return {
          displays: this.pluginState.displays,
          displayState: this.pluginState.displays.length > 0 ? 'active' : 'unknown',
        }
      }
      if (this.pluginState.displays.length > 0) {
        return { displays: this.pluginState.displays, displayState: 'active' }
      }

      this.log.info(
        'macOS host reported 0 active displays with permissions granted; waking display and retrying probe',
      )
      await Promise.resolve(this.wakeDisplay()).catch(() => false)

      for (const delayMs of this.wakeRetryDelaysMs) {
        if (this.disposed || this.probeEpoch !== epoch) {
          return { displays: this.pluginState.displays, displayState: 'unknown' }
        }
        if (delayMs > 0) {
          await sleep(delayMs)
        }
        if (this.disposed || this.probeEpoch !== epoch) {
          return { displays: this.pluginState.displays, displayState: 'unknown' }
        }
        const retried = await this.bridge.probe().catch(() => null)
        if (!retried) continue
        this.pluginState = retried
        this.hasProbedState = true
        if (retried.displays.length > 0) {
          this.broadcastStatus()
          this.log.info(`macOS host display woke with ${retried.displays.length} active display(s)`)
          return { displays: retried.displays, displayState: 'active' }
        }
        if (!retried.permissions.screenRecording || !retried.permissions.accessibility) {
          this.broadcastStatus()
          return { displays: [], displayState: 'unknown' }
        }
      }

      const displayState = await Promise.resolve(this.inspectDisplayState(0)).catch(
        () => 'unknown' as const,
      )
      this.broadcastStatus()
      this.log.warn(
        `macOS host still has 0 active displays after wake attempt (state=${displayState})`,
      )
      return { displays: [], displayState }
    })().finally(() => {
      if (this.displayWakeInFlight === run) {
        this.displayWakeInFlight = null
      }
    })

    this.displayWakeInFlight = run
    return run
  }

  /**
   * Re-probes macOS TCC permissions and active displays when the program emits `permission_lost`.
   * Reclassifies 0-active-display failures with intact TCC permissions to `display_asleep` or
   * `no_active_display` so viewers do not display a false permission-revoked banner.
   */
  private async handleMacPermissionLostNotice(
    viewer: ViewerRecord,
    originalMessage: string,
  ): Promise<void> {
    const beforeJson = JSON.stringify(this.pluginState)
    const freshState = await this.bridge.probe().catch(() => this.pluginState)
    if (this.disposed || viewer.closing) return
    this.pluginState = freshState
    if (freshState.version !== null) {
      this.hasProbedState = true
    }
    if (JSON.stringify(freshState) !== beforeJson) {
      this.broadcastStatus()
    }

    const permsOk = freshState.permissions.screenRecording && freshState.permissions.accessibility
    if (permsOk && freshState.displays.length === 0) {
      const displayState = await Promise.resolve(this.inspectDisplayState(0)).catch(
        () => 'unknown' as const,
      )
      if (this.disposed || viewer.closing) return
      const code: RemoteDesktopNoticeCode =
        displayState === 'asleep' ? 'display_asleep' : 'no_active_display'
      const message =
        displayState === 'asleep' ? DISPLAY_ASLEEP_NOTICE_MESSAGE : NO_ACTIVE_DISPLAY_NOTICE_MESSAGE
      this.log.warn(
        `Reclassified macOS permission_lost notice to ${code} (permissions intact, 0 active displays, state=${displayState})`,
      )
      this.emitNoticeToViewer(viewer, code, message)
      this.rejectAgentFrameWaiters(viewer.viewerId, message)
      return
    }

    this.emitNoticeToViewer(viewer, 'permission_lost', originalMessage)
    this.rejectAgentFrameWaiters(viewer.viewerId, originalMessage)
  }

  /**
   * Tells viewers of a Windows host that it has no active display, and every notified viewer when
   * one is back. Only the helper's display list counts: it still names the displays while capture
   * fails for another reason, such as the lock screen or a permission prompt.
   */
  private syncNoActiveDisplayNotice(): void {
    const { displays } = this.pluginState
    if (displays.length > 0) {
      this.clearNoActiveDisplayTimer()
      for (const viewer of this.viewers.values()) {
        if (!viewer.noActiveDisplayNotified || viewer.closing) continue
        viewer.noActiveDisplayNotified = false
        // The helper skips `displays.changed` when a probe was first to see the new display.
        const active = displays.find((d) => d.index === viewer.displayIndex) ?? displays[0]!
        viewer.displayIndex = active.index
        const change = {
          displays: structuredClone(displays),
          activeDisplayIndex: active.index,
        }
        this.emitToViewer(viewer, {
          type: 'remoteDesktop.displays',
          viewerId: viewer.viewerId,
          ...change,
        })
        this.sendDataLaneControl(viewer, { type: 'displays.changed', ...change })
      }
      return
    }

    if (this.platform !== 'win32' || this.disposed || this.noActiveDisplayTimer) return
    if (![...this.viewers.values()].some((v) => !v.noActiveDisplayNotified)) return
    this.noActiveDisplayTimer = setTimeout(() => {
      this.noActiveDisplayTimer = null
      if (this.disposed || this.pluginState.displays.length > 0) return
      for (const viewer of this.viewers.values()) {
        if (viewer.noActiveDisplayNotified || viewer.closing) continue
        this.emitNoticeToViewer(viewer, 'no_active_display', NO_ACTIVE_DISPLAY_NOTICE_MESSAGE)
      }
    }, NO_ACTIVE_DISPLAY_CONFIRM_MS)
    this.noActiveDisplayTimer.unref?.()
  }

  private clearNoActiveDisplayTimer(): void {
    if (!this.noActiveDisplayTimer) return
    clearTimeout(this.noActiveDisplayTimer)
    this.noActiveDisplayTimer = null
  }

  /** The OS session was locked, or unlocked. */
  onScreenLockChanged(locked: boolean): void {
    if (!this.disposed) this.screenLock.changed(locked)
  }

  private emitNoticeToViewer(
    viewer: ViewerRecord,
    code: RemoteDesktopNoticeCode,
    message: string,
  ): void {
    if (code === 'no_active_display') viewer.noActiveDisplayNotified = true
    this.emitToViewer(viewer, {
      type: 'remoteDesktop.notice',
      viewerId: viewer.viewerId,
      code,
      message,
    })
    this.sendDataLaneControl(viewer, {
      type: 'notice',
      code,
      message,
    })
  }

  private rejectAgentFrameWaiters(viewerId: string, message: string): void {
    const agentSession = this.agentByViewerId.get(viewerId)
    if (!agentSession || agentSession.frameWaiters.size === 0) return
    const waiters = [...agentSession.frameWaiters]
    agentSession.frameWaiters.clear()
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(message))
    }
  }

  private sendDataLaneControl(
    viewer: ViewerRecord,
    message: RemoteDesktopHostToViewerControl,
  ): void {
    if (!viewer.dataLaneControl) return
    void viewer.dataLaneControl.write(encodeRemoteDesktopControlMessage(message)).catch(() => {})
  }

  /**
   * Notifies every connected, non-closing viewer across all transports of its own current `mode`
   * and the host's current `activeController` whenever the active controller changes.
   */
  private notifyControllerChanged(excludeViewerId?: string): void {
    const activeController = this.activeControllerInfo()
    for (const viewer of this.viewers.values()) {
      if (viewer.closing || viewer.viewerId === excludeViewerId) continue
      this.emitToViewer(viewer, {
        type: 'remoteDesktop.modeChanged',
        viewerId: viewer.viewerId,
        mode: viewer.mode,
        activeController,
      })
    }
  }

  private emitToViewer(viewer: ViewerRecord, event: RemoteDesktopEvent): void {
    if (viewer.portEntry && this.ports.has(viewer.portEntry)) {
      viewer.portEntry.port.send({ type: 'event', event })
    }
    if (viewer.dataLaneControl) {
      if (event.type === 'remoteDesktop.modeChanged') {
        this.sendDataLaneControl(viewer, {
          type: 'mode.changed',
          viewerId: event.viewerId,
          mode: event.mode,
          activeController: event.activeController,
        })
      } else if (event.type === 'remoteDesktop.closed') {
        this.sendDataLaneControl(viewer, {
          type: 'session.closed',
          viewerId: event.viewerId,
          reason: event.reason,
        })
      }
    }
  }

  private broadcastStatus(): void {
    const event: RemoteDesktopEvent = {
      type: 'remoteDesktop.status',
      status: this.getStatus(),
    }
    for (const entry of this.ports) {
      entry.port.send({ type: 'event', event })
    }
  }

  private sharesClipboard(): boolean {
    return this.clipboard !== null && this.deps.getSettings().shareClipboard
  }

  /** Shares the clipboard with the device that controls this computer now, if it can take part. */
  private syncClipboard(): void {
    const viewer = this.activeControllerId ? this.viewers.get(this.activeControllerId) : undefined
    const shares =
      viewer?.clipboard && viewer.dataLaneControl && !viewer.paused && this.sharesClipboard()
    this.clipboard?.follow(
      viewer && shares
        ? {
            viewerId: viewer.viewerId,
            send: (message) => this.sendDataLaneControl(viewer, message),
          }
        : null,
    )
  }

  private async handleClipboardText(viewer: ViewerRecord, came: CameText): Promise<void> {
    if (viewer.mode !== 'control' || !this.clipboard) return
    const kept = this.sharesClipboard() && (await this.clipboard.keep(came))
    if (!came.paste || viewer.mode !== 'control') return
    await this.pauseAgentComputerUseIfNeeded()
    const input: RemoteDesktopInputEvent[] = kept
      ? [{ kind: 'key', code: 'KeyV', action: 'press', modifiers: [this.pasteModifier] }]
      : typedText(came.text)
    for (const event of input) {
      await viewer.pluginStreams.sendControl({ type: 'input', event }).catch(() => {})
    }
    // An app may take a moment to act on the shortcut, and would take an Enter that follows first.
    if (kept) await delay(PASTE_MS)
  }

  private get pasteModifier(): RemoteDesktopModifier {
    return this.platform === 'darwin' ? 'meta' : 'ctrl'
  }

  private syncIndicator(): void {
    this.syncClipboard()
    const indicator = this.getIndicatorState()
    const encoded = JSON.stringify(indicator)
    if (encoded === this.lastIndicatorJson) return
    this.lastIndicatorJson = encoded
    this.deps.onIndicatorChange?.(indicator)
  }
}
