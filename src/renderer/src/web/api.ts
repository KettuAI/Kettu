// `window.kettu` for the web client: the agent and terminal hosts over the encrypted channel, the
// host's settings and host-level actions as its owner's calls to the host, and in place of main
// what a browser can do itself. What needs the desktop app's own window is never offered: the
// page hides it, and a call that comes anyway is refused.

import {
  attentionSetting,
  attentionBackgroundTasks,
  attentionNotice,
  attentionSoundScenario,
  pushedAttention,
  type AttentionNotice,
} from '@shared/attention'
import { emptyBrowserExtensionUpdateStatus } from '@shared/browser-extension-updates'
import {
  isPlayableNotificationSoundPreset,
  resolveNotificationSound,
} from '@shared/notification-sounds'
import type { DeviceEvent } from '@shared/device-host'
import {
  REMOTE_DESKTOP_ID,
  encodeRemoteDesktopControlMessage,
  isRemoteDesktopLocalMethod,
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_VIDEO_CHANNEL,
  RemoteDesktopControlDecoder,
  RemoteDesktopVideoStreamDecoder,
  type RemoteDesktopBinaryViewerHandle,
  type RemoteDesktopBinaryViewerOpenParams,
  type RemoteDesktopEvent,
  type RemoteDesktopHostToViewerControl,
  type RemoteDesktopRouteKind,
  type RemoteDesktopViewerError,
  type RemoteDesktopViewerInbound,
  type RemoteDesktopViewerToHostControl,
} from '@shared/remote-desktop'
import { formatPortErrorMessage, PortRequestError } from '@shared/port-rpc'
import { DATA_LANE_FEATURE } from '@shared/remote/data-lane'
import type { MuxStream } from '@shared/remote/stream-mux'
import type { WebDataLane } from '@shared/remote/web-data-lane'
import type { HostEvent } from '@shared/agent-host'
import type { HostToMain } from '@shared/host-control'
import type { ArtifactContent } from '@shared/artifacts'
import { CANVAS_FILE } from '@shared/canvas-doc'
import { DEBUG_OFF } from '@shared/debug'
import type { AppCommand, KettuApi } from '@shared/ipc'
import { safeName } from '@shared/file-name'
import { matchLocale } from '@shared/locale'
import type { PortConnectionState } from '@shared/port-rpc'
import type { Platform } from '@shared/platform'
import { randomId } from '@shared/random-id'
import { normalizeDeviceName } from '@shared/remote/device'
import type { HostAttention } from '@shared/remote/host-admin'
import type { RemoteStatus } from '@shared/remote/status'
import { parseHostRenamed, type DirectAddress } from '@shared/remote/protocol'
import {
  parseJoined,
  type DiagnosticsStatus,
  type HostAdminArgs,
  type HostAdminEvent,
  type HostAdminMethod,
  type HostAdminParams,
  type HostAdminResult,
  type HostInfo,
} from '@shared/remote/host-admin'
import { parseDiscoveryEvent } from '@shared/remote/discovery'
import type { TerminalEvent } from '@shared/terminal-host'
import { compareReleaseVersions, normalizeReleaseVersion } from '@shared/updates'
import { ClipboardBlocked, writeClipboardItem } from '@renderer/lib/clipboard-access'
import { copyPath } from '@renderer/lib/copy-path'
import { blobOf } from '@renderer/lib/media-blobs'
import { copyText } from '@renderer/lib/copy-text'
import { onFrameKey } from '@renderer/lib/frame-keys'
import {
  reduceWebHost,
  useWebHostStore,
  type WebHost,
  type WebHostRoute,
} from '@renderer/stores/web-host'
import { devicePlatform, pageAddress } from './browser-env'
import { exportAs } from './exports'
import { closeFrame, exportFiles, openFrame } from './frames'
import type { HostPool } from './host-pool'
import { folderOf, homeStart } from './host-path'
import { askHostPath, type HostPathPurpose } from './host-path-request'
import type { HostLink, LinkState } from '@shared/remote/link'
import { artifactAt, otherLink, type OtherLink } from './links'
import { HOSTED, accountUrl, relayUrl } from './hosted/config'
import {
  createShortPairingCode,
  redeemShortPairingCode,
  revokeShortPairingCode,
} from '@shared/remote/short-pairing'
import type { RemoteTransferItem } from '@shared/remote/transfers'
import {
  cancelWebTransfer,
  downloadFile,
  downloadRemoteArchiveWeb,
  downloadRemoteFileWeb,
  mediaRequest,
  saveMedia,
  type SaveProgress,
} from './media'
import {
  browserNotifications,
  notifyAttention,
  notifyTest,
  type WebNotifyDeps,
} from './notifications'
import { playWebAudioBytes, playWebNotificationSound } from '@renderer/lib/notification-sound'
import type { NotificationSoundScenario } from '@shared/notification-sounds'
import type { SettingsFile } from '@shared/settings'
import { readThemeMix, resolveMixOwner } from '@shared/theme-mix'
import { resolveEffectiveTheme } from '@shared/theme-tweaks'
import { pushProblem, type WebPush } from './push'
import type { WebSettings } from './settings'
import { followTabFront, noteTabAttention } from './tab-attention'
import { REFUSED_HOSTS, refused as unsupported } from './refused-hosts'
import { webReports } from './report'
import { pushWebPerfRecords } from './perf-buffer'
import { pickThemeFile, webThemes, type AdminCall } from './themes'
import { createWebUpdateController } from './update-restart'

const never = (): (() => void) => () => {}

/** Renders a decoded browser image source to a PNG blob for async clipboard writes. */
async function drawRasterToPng(
  source: CanvasImageSource,
  width: number,
  height: number,
): Promise<Blob> {
  const w = Math.round(width)
  const h = Math.round(height)
  if (w < 1 || h < 1) throw new Error('Could not decode image for clipboard')
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(w, h)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Could not create canvas context for clipboard image')
    context.drawImage(source, 0, 0, w, h)
    return await canvas.convertToBlob({ type: 'image/png' })
  }
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Could not create canvas context for clipboard image')
    context.drawImage(source, 0, 0, w, h)
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((encoded) => {
        if (encoded) resolve(encoded)
        else reject(new Error('Could not encode image as PNG'))
      }, 'image/png')
    })
  }
  throw new Error('Could not convert image to PNG in this browser')
}

/** Converts a non-PNG raster image blob into `image/png` so `navigator.clipboard.write` accepts it. */
async function rasterBlobToPng(blob: Blob): Promise<Blob> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob)
    try {
      return await drawRasterToPng(bitmap, bitmap.width, bitmap.height)
    } finally {
      bitmap.close?.()
    }
  }
  if (typeof Image !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const url = URL.createObjectURL(blob)
    try {
      const image = new Image()
      image.crossOrigin = 'anonymous'
      image.src = url
      await image.decode()
      return await drawRasterToPng(image, image.naturalWidth, image.naturalHeight)
    } finally {
      URL.revokeObjectURL(url)
    }
  }
  throw new Error('Could not decode image for clipboard in this browser')
}

type AttentionMessage = Extract<HostToMain, { type: 'host:attention' }>

/** A save the page reads itself shows its progress in a toast, whose Cancel gives it up. */
async function saveProgress(name: string, cancel: () => void): Promise<SaveProgress> {
  const [{ lastingToast }, { i18n }] = await Promise.all([
    import('@renderer/components/ui/toast'),
    import('@renderer/lib/i18n'),
  ])
  const title = (percent: number) => i18n.t('web:media.saving', { name, percent })
  const shown = lastingToast(title(0), { label: i18n.t('common:actions.cancel'), onClick: cancel })
  let last = 0
  return {
    update: (done, size) => {
      const percent = size > 0 ? Math.floor((done / size) * 100) : 0
      if (percent === last) return
      last = percent
      shown.update(title(percent))
    },
    close: shown.close,
  }
}

export { devicePlatform, pageAddress }

type ReceiveWebDiagnostics = (status: DiagnosticsStatus | null) => void

/**
 * Lazily loads `@renderer/stores/diagnostics` on first use so evaluating `web/api.ts` before
 * `window.kettu` is initialized never imports `@renderer/lib/platform`. Applies snapshots with a
 * monotonic sequence guard so slower async imports never overwrite newer snapshots or `null`
 * resets, and runs synchronously once the store module has loaded.
 */
export function createWebDiagnosticsSync(
  load: () => Promise<ReceiveWebDiagnostics> = () =>
    import('@renderer/stores/diagnostics').then((mod) => mod.receiveWebDiagnostics),
): (status: DiagnosticsStatus | null) => Promise<void> {
  let receive: ReceiveWebDiagnostics | null = null
  let loading: Promise<ReceiveWebDiagnostics> | null = null
  let seq = 0

  return (status: DiagnosticsStatus | null): Promise<void> => {
    const current = ++seq
    if (receive) {
      receive(status)
      return Promise.resolve()
    }
    loading ??= load()
      .then((fn) => {
        receive = fn
        return fn
      })
      .catch((error: unknown) => {
        loading = null
        throw error
      })
    return loading
      .then((fn) => {
        if (current === seq) fn(status)
      })
      .catch((error: unknown) => {
        console.warn('Could not update web diagnostics state', error)
      })
  }
}

const syncWebDiagnostics = createWebDiagnosticsSync()

/** A call whose answer means nothing beyond having come. */
async function done(call: Promise<unknown>): Promise<void> {
  await call
}

/** What a notification opens, on the other computer it came from. */
export function commandOn(hostId: string, command: AppCommand): AppCommand {
  return command.kind === 'open-session' ? { ...command, hostId } : command
}

/** A host's connection state as a window's port reports it. */
function portState(link: HostLink): PortConnectionState {
  const { state } = link
  if (state.kind === 'connected') return 'connected'
  if (state.kind === 'stopped') return 'failed'
  return state.kind === 'reconnecting' && state.kept ? 'resuming' : 'reconnecting'
}

/** What the web client knows of the host it connects to beyond the link. */
export interface WebHostContext {
  /** The host's key as this browser paired with it, encoded. */
  id: string
  /** The page's own address, which this browser reaches the host at; null through the relay. */
  address: DirectAddress | null
  /** The names this browser kept from the last welcome, shown until the next one. */
  known: { name: string; deviceName: string }
  /** Clears what this browser keeps for the host and goes back to pairing. */
  forget(): Promise<void>
  /** This browser's storage for the host, which serves the page from its own origin. */
  storage: Pick<Storage, 'getItem' | 'setItem'> | null
  /** The host's Web Push to this browser, absent in tests. */
  push?: WebPush
  /** Optional browser Data Lane (direct WS, self-hosted relay WS, or WebRTC P2P). */
  dataLane?: WebDataLane
  /** True when the page reaches the host through an official relay (never fallback RD to RPC). */
  officialRelayOnly?: boolean
  /** The other computers the page connects to. */
  pool?: HostPool
  /** Whether one of them has this browser's push subscription. */
  pushedBy?(hostId: string): boolean
}

/** The host as Settings shows it, once the link's state changed to `state` at `now`. */
export function webHost(
  previous: WebHost,
  state: LinkState,
  now: number,
  route: WebHostRoute = { relay: relayUrl },
): WebHost {
  return reduceWebHost(previous, state, now, route)
}

function askPath(
  purpose: HostPathPurpose,
  initial: string | null,
  commit?: (path: string) => Promise<void>,
): Promise<string | null> {
  const platform = window.kettu.hostPlatform()
  return askHostPath({
    purpose,
    initial: initial === null ? homeStart(platform) : folderOf(initial, platform),
    ...(commit ? { commit } : {}),
  })
}

export function webApi(link: HostLink, settings: WebSettings, context: WebHostContext): KettuApi {
  // The last welcome's, kept while the link reconnects.
  let hostSystem: Platform | null = null
  const webTransferListeners = new Set<(item: RemoteTransferItem) => void>()
  const emitWebTransfer = (item: RemoteTransferItem): void => {
    for (const listener of webTransferListeners) listener(item)
  }
  const remoteChangedListeners = new Set<(status: RemoteStatus) => void>()
  let lastRemoteStatus: RemoteStatus | null = null
  let remoteRev = 0
  const emitRemoteStatus = (status: RemoteStatus): void => {
    lastRemoteStatus = status
    for (const listener of remoteChangedListeners) listener(status)
  }
  const adminAt =
    (at: HostLink): AdminCall =>
    <M extends HostAdminMethod>(
      method: M,
      ...params: HostAdminArgs<M>
    ): Promise<HostAdminResult<M>> =>
      at.request(method, params[0]) as Promise<HostAdminResult<M>>
  const admin = adminAt(link)
  const { pool } = context
  const others: OtherLink | undefined = pool && ((hostId) => pool.linkOf(hostId))
  const keeps = (ref: string): { link: HostLink; id: string } => artifactAt(link, others, ref)
  /**
   * The link to the host a transfer names. One the page no longer knows fails: its path must never
   * be read on the page's own computer instead.
   */
  const transferLink = (hostId: string): HostLink =>
    !pool || hostId === context.id || hostId === 'web' ? link : otherLink(others, hostId)
  const adminEvent = <T extends HostAdminEvent['type']>(
    type: T,
    listener: (event: Extract<HostAdminEvent, { type: T }>) => void,
  ): (() => void) =>
    link.onAdminEvent((event) => {
      if (event.type === type) listener(event as Extract<HostAdminEvent, { type: T }>)
    })

  // The host's facts, read again at each connection, as the host may have been updated.
  let info: Promise<HostInfo> | null = null
  let diagnostics: Promise<DiagnosticsStatus | null> | null = null
  const readDiagnostics = (known?: HostInfo | null): Promise<DiagnosticsStatus | null> => {
    const current = known ?? useWebHostStore.getState().info
    if (current && !current.diagnostics) {
      return syncWebDiagnostics(null).then(() => null)
    }
    return (diagnostics ??= (current ? Promise.resolve(current) : hostInfo())
      .then(async (resolved) => {
        if (!resolved.diagnostics) {
          await syncWebDiagnostics(null)
          return null
        }
        const status = await admin('diagnostics.status')
        await syncWebDiagnostics(status)
        return status
      })
      .catch((error: unknown) => {
        diagnostics = null
        console.warn("Could not read the host's diagnostics", error)
        return null
      }))
  }
  const hostInfo = (): Promise<HostInfo> =>
    (info ??= admin('host.info').then(
      (read) => {
        useWebHostStore.setState({ info: read })
        diagnostics = null
        if (read.diagnostics) void readDiagnostics(read)
        else void syncWebDiagnostics(null)
        return read
      },
      (error: unknown) => {
        info = null
        throw error
      },
    ))

  useWebHostStore.setState({
    host: {
      id: context.id,
      name: context.known.name,
      platform: null,
      version: null,
      address: context.address,
      connection: { state: 'connecting' },
      lastOnlineAt: null,
      device: { id: null, name: context.known.deviceName },
    },
    actions: {
      rename: (name) => link.send({ type: 'rename', name }),
      forget: () => context.forget(),
    },
  })
  link.onState((state) => {
    if (state.kind === 'connected') hostSystem = state.welcome.host.platform
    const { host } = useWebHostStore.getState()
    if (host) {
      const route =
        link.currentRoute?.key === 'p2p' ? { peer: true as const } : context.pool?.relayOf(link)
      useWebHostStore.setState({ host: webHost(host, state, Date.now(), route) })
    }
    if (state.kind === 'connected') {
      info = null
      hostInfo().catch((error: unknown) => console.error('Could not read the host', error))
    }
  })
  link.onMessage((message) => {
    // The host dropped patches for this browser, which fell behind: the sessions and git views read again.
    if (message.type === 'resync') {
      void import('@renderer/stores/threads').then(({ rewatchAll }) => rewatchAll())
      void import('@renderer/stores/git').then(({ rewatchGit }) => rewatchGit(null))
      return
    }
    const { host } = useWebHostStore.getState()
    if (!host) return
    const name = parseHostRenamed(message)
    if (name) useWebHostStore.setState({ host: { ...host, name } })
    if (message.type !== 'renamed' || typeof message.name !== 'string') return
    useWebHostStore.setState({ host: { ...host, device: { ...host.device, name: message.name } } })
  })

  // What a notification's click opens, as main sends a window its menu's commands.
  const commands = new Set<(command: AppCommand) => void>()
  const notices = new Set<(notice: AttentionNotice) => void>()
  const inFront = (): boolean => document.visibilityState === 'visible' && document.hasFocus()
  followTabFront(inFront)
  const open = (command: AppCommand): void => {
    window.focus()
    for (const listener of commands) listener(command)
  }
  adminEvent('remote.changed', ({ status }) => {
    remoteRev += 1
    emitRemoteStatus(status)
  })
  adminEvent('diagnostics.changed', ({ status }) => {
    void syncWebDiagnostics(status)
  })
  const webUpdates = createWebUpdateController({
    admin,
    onAdminChanged: (listener) => adminEvent('updates.changed', (event) => listener(event.status)),
    getHostInfo: () => hostInfo().catch(() => null),
    getCachedHostInfo: () => useWebHostStore.getState().info,
    getSelfDeviceId: () =>
      link.state.kind === 'connected'
        ? link.state.welcome.device.id
        : (useWebHostStore.getState().host?.device.id ?? null),
  })
  const themesApi = webThemes({
    admin,
    onHostChanged: (listener) => adminEvent('themes.changed', ({ themes }) => listener(themes)),
    onConnected: (listener) =>
      link.onState((state) => {
        if (state.kind === 'connected') listener()
      }),
    settings,
    storage: context.storage,
    pickFile: pickThemeFile,
    download: downloadFile,
    copyPath,
  })
  const tryPlayWebThemeSound = async (
    scenario: NotificationSoundScenario,
    currentSettings: SettingsFile,
  ): Promise<boolean> => {
    try {
      const state = await themesApi.get()
      if (state.safeMode?.active) return false
      const mix = readThemeMix(currentSettings.appearance)
      const owner = resolveMixOwner(
        state.chosen,
        mix.sounds,
        state.installed.map((entry) => entry.id),
      )
      const soundTheme = resolveEffectiveTheme(state, owner.id, { includeTweaks: owner.useTweaks })
      const asset = soundTheme?.sounds?.[scenario]
      if (!asset) return false
      const payload = await themesApi.readAsset?.(owner.id, asset)
      if (!payload) return false
      const binary = atob(payload.dataBase64)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      return await playWebAudioBytes(bytes)
    } catch {
      return false
    }
  }
  /** Tells the user what needs them, on the page's own host or on the other `hostId` names. */
  const tell = (attention: HostAttention, hostId: string | null): void => {
    const currentSettings = settings.current()
    const isPushed =
      document.visibilityState === 'hidden' &&
      (hostId === null ? context.push?.active : context.pushedBy?.(hostId)) === true &&
      pushedAttention({ type: 'host:attention', ...attention } as AttentionMessage) !== null
    noteTabAttention(attention, { settings: () => currentSettings, inFront })
    const deps: WebNotifyDeps = {
      notifications: browserNotifications(),
      settings: () => currentSettings,
      inFront,
      hostId,
      clickHost: hostId === null ? (context.push?.host ?? null) : (pool?.relayIdOf(hostId) ?? null),
      open: (command) => open(hostId === null ? command : commandOn(hostId, command)),
      // The host pushes a page out of view what it pushes any device.
      pushed: () => isPushed,
    }
    if (attentionBackgroundTasks(attention) > 0 && !inFront()) {
      void import('@renderer/lib/i18n')
        .then(({ i18n }) =>
          notifyAttention(attention, {
            ...deps,
            stillRunning: (count, body) =>
              i18n.t('web:notifications.stillRunning', { count, body }),
          }),
        )
        .catch(() => {})
    } else {
      void notifyAttention(attention, deps)
    }
    if (!isPushed && currentSettings.notifications[attentionSetting(attention)]) {
      const scenario = attentionSoundScenario(attention)
      const preset = resolveNotificationSound(currentSettings.notifications, scenario, {
        focused: inFront(),
      })
      if (preset) {
        void (async () => {
          const playedCustom = await tryPlayWebThemeSound(scenario, currentSettings)
          if (!playedCustom) await playWebNotificationSound(preset)
        })()
      }
    }
    // In front, a session's turn shows in the page in place of the browser's notification.
    const notice = inFront() ? attentionNotice(attention, attention.title, hostId) : null
    if (notice && currentSettings.notifications[attentionSetting(attention)]) {
      for (const listener of notices) listener(notice)
    }
  }
  adminEvent('attention', ({ attention }) => tell(attention, null))
  pool?.onAttention((hostId, attention) => {
    // Named, as main names another computer's.
    void import('@renderer/lib/i18n').then(({ i18n }) => {
      const title = i18n.t('web:notifications.onHost', {
        host: pool.nameOf(hostId),
        title: attention.title,
      })
      tell(typeof attention.title === 'string' ? { ...attention, title } : attention, hostId)
    })
  })
  context.push?.onOpen(open)

  const connectionListener = (listener: (state: PortConnectionState) => void): (() => void) => {
    let last: PortConnectionState | null = null
    return link.onState(() => {
      const state = portState(link)
      if (state === last || (last === null && link.state.kind === 'connecting')) return
      last = state
      listener(state)
    })
  }

  return {
    platform: devicePlatform(navigator),
    client: 'web',
    hostPlatform: () => hostSystem ?? devicePlatform(navigator),
    systemLocale: matchLocale(navigator.languages),
    app: {
      // Info of the connected host computer; the browser's own bundle version is `clientVersion`.
      getInfo: () => hostInfo(),
      userAtWindow: async () => false,
      // Links open in this browser itself, which the page cannot name.
      defaultBrowser: async () => ({ name: null, icon: null }),
      // macOS Dock tile and bundle icon inspection apply only to the macOS desktop app.
      dockIconStatus: async () => 'unsupported',
      bundleIconStatus: async () => 'unsupported',
      // A page cannot read its own pixels.
      captureRect: async () => null,
      respondQuit: async () => {},
      restart: async () => {},
      onConfirmQuit: never,
      onConfirmQuitResolved: never,
      setUnsaved: () => {},
      setUnsavedGuards: () => {},
      setPageVisibility: () => {},
      closeWindow: () => {},
      reloadWindow: () => window.location.reload(),
      quitByShortcut: () => {},
      onCommand: (listener) => {
        commands.add(listener)
        return () => commands.delete(listener)
      },
      onAttention: (listener) => {
        notices.add(listener)
        return () => notices.delete(listener)
      },
      reportInteractive: () => {},
      onShortcut: onFrameKey,
    },
    artifacts: {
      open: (id) => openFrame(link, id),
      close: (url) => closeFrame(link, url),
      // Only a desktop host captures previews; the daemon's artifacts show none.
      thumbnail: async (ref, version, layout) => {
        const { link: at, id } = keeps(ref)
        const known = at === link ? useWebHostStore.getState().info : null
        if (known && !known.thumbnails) return null
        return adminAt(at)('artifacts.thumbnail', { id, version, layout }).catch(() => null)
      },
      partThumbnail: async (ref, version, part) => {
        const { link: at, id } = keeps(ref)
        if (at === link && !useWebHostStore.getState().info?.partThumbnails) return null
        return adminAt(at)('artifacts.partThumbnail', { id, version, part }).catch(() => null)
      },
      openExternal: () => unsupported('open an artifact outside the app'),
      reveal: () => unsupported('show an artifact in the file manager'),
      export: async (ref, version) => {
        const { link: at, id } = keeps(ref)
        const read = (await at.request('artifacts.read', { id, version })) as ArtifactContent
        if (read.files.length > 1 || read.files.some((f) => f.path === CANVAS_FILE)) {
          return exportFiles(at, id, read)
        }
        downloadFile(new Blob([read.html], { type: 'text/html' }), `${read.title || id}.html`)
        return true
      },
      exportAs: async (ref, version, format, sheet) => {
        const { link: at, id } = keeps(ref)
        return exportAs(at, id, version, format, sheet, () =>
          adminAt(at)('artifacts.printPdf', { id, version }),
        )
      },
      import: () => unsupported('import an artifact'),
      onBlocked: never,
      onStopped: never,
      onFrameFailed: never,
      onNavigated: never,
      // A frame's picks come over the port the page hands it, never from the host.
      onSelected: never,
      // A frame's errors come over its port too.
      onPageError: never,
      png: async (ref, version, page, size, name) => {
        const { link: at, id } = keeps(ref)
        const url = await adminAt(at)('artifacts.png', { id, version, page, size })
        if (!url) throw new Error('The host could not render the page')
        const bytes = Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), (c) => c.charCodeAt(0))
        downloadFile(new Blob([bytes], { type: 'image/png' }), `${safeName(name, 'page')}.png`)
        return true
      },
      pageImage: async (ref, version, page, size) => {
        const { link: at, id } = keeps(ref)
        const url = await adminAt(at)('artifacts.png', { id, version, page, size })
        return url ? url.slice(url.indexOf(',') + 1) : null
      },
    },
    // Only the desktop app signs in to a Kettu account so far.
    account: {
      status: () => unsupported('sign in to a Kettu account'),
      check: () => unsupported('sign in to a Kettu account'),
      signIn: () => unsupported('sign in to a Kettu account'),
      cancelSignIn: () => unsupported('sign in to a Kettu account'),
      signOut: () => unsupported('sign in to a Kettu account'),
      onChanged: never,
    },
    sharing: {
      status: () => admin('sharing.status'),
      refresh: () => admin('sharing.refresh'),
      connect: (token, accountId) => admin('sharing.connect', { token, accountId }),
      remove: () => admin('sharing.remove'),
      publish: (id, version, target, access, code) =>
        admin('sharing.publish', {
          id,
          version,
          target,
          access,
          ...(code ? { code } : {}),
        }),
      update: (id, version) => admin('sharing.update', { id, version }),
      setAccess: (id, access, code) =>
        admin('sharing.setAccess', { id, access, ...(code ? { code } : {}) }),
      setCode: (id, code) => admin('sharing.setCode', { id, code }),
      newCode: (id) => admin('sharing.newCode', { id }),
      openLink: (id) => admin('sharing.openLink', { id }),
      visitors: (id) => admin('sharing.visitors', { id }),
      unpublish: (id) => admin('sharing.unpublish', { id }),
      openPage: (ref) => admin('sharing.openPage', { ref }),
      stopPage: (ref) => admin('sharing.stopPage', { ref }),
      setAuto: (enabled) => admin('sharing.setAuto', { enabled }),
      onChanged: (listener) => adminEvent('sharing.changed', (event) => listener(event.status)),
    },
    marketplace: {
      setKeys: (patch) => admin('marketplace.setKeys', { patch }),
      setAgentEnv: (agentId, variable, value) =>
        admin('marketplace.setAgentEnv', { agentId, variable, value }),
    },
    sshVault: {
      get: () => admin('sshVault.get'),
      setEnabled: (enabled) => admin('sshVault.setEnabled', { enabled }),
      upsertServer: (input) => admin('sshVault.upsertServer', { input }),
      bulkUpdateServers: (ids, patch) => admin('sshVault.bulkUpdateServers', { ids, patch }),
      deleteServers: (ids) => admin('sshVault.deleteServers', { ids }),
      trustHostKeys: (entries) => admin('sshVault.trustHostKeys', { entries }),
      upsertCredential: (input) => admin('sshVault.upsertCredential', { input }),
      deleteCredential: (id) => admin('sshVault.deleteCredential', { id }),
      discoverConfig: () => admin('sshVault.discoverConfig'),
      importServers: (candidates, options) =>
        admin('sshVault.importServers', { candidates, options }),
      queryAudit: (query) => admin('sshVault.queryAudit', { query }),
      exportAudit: () => admin('sshVault.exportAudit'),
      openConfig: () => Promise.resolve(),
      chooseKeyFile: () => Promise.resolve(null),
      inspectKeyFile: (filePath) => admin('sshVault.inspectKeyFile', { filePath }),
      onChanged: (listener) => adminEvent('sshVault.changed', (event) => listener(event.snapshot)),
    },
    remote: {
      status: async () => {
        const at = remoteRev
        const status = await admin('remote.status')
        if (remoteRev === at) lastRemoteStatus = status
        return status
      },
      pair: () => admin('remote.pair'),
      closePairing: (codeId) => done(admin('remote.closePairing', { codeId })),
      answerPairing: (codeId, add, name, attempt) =>
        done(
          admin('remote.answerPairing', {
            codeId,
            add,
            name,
            ...(attempt !== undefined ? { attempt } : {}),
          }),
        ),
      createShortCode: (link, expiresAt) =>
        HOSTED
          ? createShortPairingCode({ base: accountUrl, link, expiresAt })
          : Promise.resolve(null),
      redeemShortCode: (code) =>
        HOSTED
          ? redeemShortPairingCode({ base: accountUrl, code })
          : Promise.resolve({ ok: false, reason: 'unreachable' }),
      revokeShortCode: (code) =>
        HOSTED ? revokeShortPairingCode({ base: accountUrl, code }) : Promise.resolve(),
      pendingDiscovery: () => admin('remote.pendingDiscovery'),
      answerDiscovery: (requestId, add, name) =>
        admin('remote.answerDiscovery', { requestId, add, name }),
      onDiscovery: (listener) =>
        adminEvent('remote.discovery', (event) => {
          const parsed = parseDiscoveryEvent(event.event)
          if (parsed) listener(parsed)
        }),
      onDeviceJoined: (listener) =>
        adminEvent('remote.deviceJoined', (event) => {
          const joined = parseJoined(event)
          if (joined) listener(joined)
        }),
      // Asked in the desktop app's own window, about itself.
      offer: () => Promise.resolve(null),
      answerOffer: () => unsupported('turn remote access on for the account'),
      onOffer: never,
      renameDevice: async (id, name) => {
        const failed = await admin('remote.renameDevice', { id, name })
        if (failed === null) {
          const renamed = normalizeDeviceName(name)
          const at = ++remoteRev
          if (renamed && lastRemoteStatus) {
            emitRemoteStatus({
              ...lastRemoteStatus,
              devices: lastRemoteStatus.devices.map((device) =>
                device.id === id ? { ...device, name: renamed } : device,
              ),
            })
          }
          void admin('remote.status')
            .then((status) => {
              if (remoteRev !== at) return
              if (
                renamed &&
                !status.devices.some((device) => device.id === id && device.name === renamed)
              ) {
                emitRemoteStatus({
                  ...status,
                  devices: status.devices.map((device) =>
                    device.id === id ? { ...device, name: renamed } : device,
                  ),
                })
                return
              }
              emitRemoteStatus(status)
            })
            .catch(() => {})
        }
        return failed
      },
      removeDevice: (id) => admin('remote.removeDevice', { id }),
      disconnectDevice: (id) => admin('remote.disconnectDevice', { id }),
      activity: (id) => admin('remote.activity', { id }),
      reset: () => done(admin('remote.reset')),
      retryDirect: () => done(admin('remote.retryDirect')),
      // Where another computer listens is only shown here, never changed.
      listenChoices: () => Promise.resolve([]),
      retryRelay: () => done(admin('remote.retryRelay')),
      measureRelays: () => done(admin('remote.measureRelays')),
      useOwnRelay: (input) => admin('remote.useOwnRelay', input),
      addOwnRelay: (input) => admin('remote.addOwnRelay', input),
      updateOwnRelay: (input) => admin('remote.updateOwnRelay', input),
      removeOwnRelay: (id) => done(admin('remote.removeOwnRelay', { id })),
      reorderRelays: (order) => done(admin('remote.reorderRelays', { order })),
      setRelayMode: (mode) => done(admin('remote.setRelayMode', { mode })),
      userForwardsStatus: () =>
        admin('forwards.status').catch(() => ({
          enabled: settings.current().remote.allowUserForwards,
          activeTunnels: [],
        })),
      disconnectAllUserForwards: () => admin('forwards.disconnectAll'),
      inboxStatus: () =>
        admin('inbox.status').catch(() => {
          const inbox = settings.current().remote.inbox
          const resolvedDir = inbox.dir?.trim() || '~/Downloads/Kettu Drop'
          return {
            resolvedDir,
            defaultDir: '~/Downloads/Kettu Drop',
            isCustomDir: inbox.dir !== null && inbox.dir.trim().length > 0,
            freeBytes: null,
            requireConfirm: inbox.requireConfirm,
            minFreeBytes: inbox.minFreeBytes,
            activeTransfers: 0,
            recent: [],
          }
        }),
      chooseInboxDir: () => unsupported('open a native folder dialog on the host'),
      openInboxDir: () => unsupported('open the host file manager'),
      // Only the windows of the receiving computer itself are asked.
      pendingInboxAsks: () => Promise.resolve([]),
      answerInboxAsk: () => Promise.reject(new Error('Answered on the host itself')),
      listHostPorts: () => admin('forwards.listPorts').catch(() => []),
      downloadFile: async (input) =>
        downloadRemoteFileWeb(transferLink(input.hostId), input, emitWebTransfer),
      downloadArchive: async (input) =>
        downloadRemoteArchiveWeb(transferLink(input.hostId), input, emitWebTransfer),
      uploadFile: () => unsupported('stream binary files to host inbox from the browser'),
      cancelTransfer: async (transferId) => cancelWebTransfer(transferId),
      openTunnel: () => unsupported('open local TCP port tunnels from the browser'),
      closeTunnel: () => unsupported('close local TCP port tunnels from the browser'),
      listTunnels: () => Promise.resolve([]),
      discoverPorts: () => admin('forwards.listPorts').catch(() => []),
      onChanged: (listener) => {
        remoteChangedListeners.add(listener)
        return () => {
          remoteChangedListeners.delete(listener)
        }
      },
      onUserForwardsChanged: (listener) =>
        adminEvent('forwards.changed', (event) => listener(event.status)),
      onInboxChanged: (listener) => adminEvent('inbox.changed', (event) => listener(event.status)),
      onInboxAsks: () => () => {},
      onTransferEvent: (listener) => {
        webTransferListeners.add(listener)
        return () => {
          webTransferListeners.delete(listener)
        }
      },
      onPairing: (listener) => adminEvent('remote.pairing', (event) => listener(event.event)),
    },
    // 已配对 Web 客户端经主机 HostAdmin 管理目标主机的 E2EE 云同步状态与策略。
    configSync: {
      getState: () => admin('sync.status'),
      enableFresh: () => unsupported('initialize a new E2EE sync master key from the browser'),
      restoreWithRecoveryCode: () =>
        unsupported('restore an E2EE sync recovery code from the browser'),
      requestKeyHandoff: (targetHostId) =>
        admin('sync.handoff', targetHostId ? { targetHostId } : {}),
      approveKeyHandoff: () => unsupported('approve E2EE sync key handoff from the browser'),
      rejectKeyHandoff: () => unsupported('reject E2EE sync key handoff from the browser'),
      getRecoveryCode: () => unsupported('view the E2EE sync recovery code from the browser'),
      setEnabled: (enabled) => admin('sync.setEnabled', { enabled }),
      setDomainEnabled: (domain, enabled) => admin('sync.setDomain', { domain, enabled }),
      setBotPersonasBackupOnly: (backupOnly) =>
        admin('sync.setBotPersonasBackupOnly', { backupOnly }),
      takeoverBot: (botId, fallback) =>
        admin('sync.takeoverBot', fallback ? { botId, fallback } : { botId }),
      setRelayPushEnabled: () => unsupported('toggle E2EE sync relay push from the browser'),
      setAutoTrustKeyHandoff: (enabled) => admin('sync.setAutoTrustHandoff', { enabled }),
      setRequireExecutableGate: (enabled) => admin('sync.setRequireExecutableGate', { enabled }),
      setBackend: (backendId) => admin('sync.setBackend', { backendId }),
      syncNow: () => admin('sync.now'),
      resolveGateItems: () => unsupported('approve E2EE sync gate items from the browser'),
      resolveConflict: () => unsupported('resolve E2EE sync conflicts from the browser'),
      restoreSnapshot: () => unsupported('restore E2EE sync snapshots from the browser'),
      resetCloudVault: () => unsupported('reset E2EE sync vault from the browser'),
      onChange: (listener) => adminEvent('sync.changed', (event) => listener(event.state)),
    },
    // The page a computer serves reaches that computer alone, which Settings > Hosts shows from the
    // connection itself.
    hosts: context.pool?.api ?? REFUSED_HOSTS,
    settings: {
      get: () => settings.get(),
      update: (patch) => settings.update(patch),
      onChanged: (listener) => settings.onChanged(listener),
      addAgent: (harnessId, name, folder, options) =>
        admin('settings.addAgent', {
          harnessId,
          name,
          folder,
          ...(options?.sharedConfig !== undefined ? { sharedConfig: options.sharedConfig } : {}),
        }),
      renameAgent: (agentId, name) => done(admin('settings.renameAgent', { agentId, name })),
      setAgentColor: (agentId, color) => done(admin('settings.setAgentColor', { agentId, color })),
      setAgentSharedConfig: (agentId, sharedConfig) =>
        done(admin('settings.setAgentSharedConfig', { agentId, sharedConfig })),
      removeAgent: (agentId, trash, options) =>
        done(
          admin('settings.removeAgent', {
            agentId,
            trash,
            ...(options?.permanent ? { permanent: true } : {}),
          }),
        ),
    },
    shortcuts: {
      globalStatus: async () => ({ shortcut: '', state: 'disabled', wayland: false }),
      retryGlobal: async () => ({ shortcut: '', state: 'disabled', wayland: false }),
      onGlobalStatusChanged: () => () => {},
    },
    areaCapture: { start: async () => {}, take: async () => null },
    themes: themesApi,
    avatars: {
      load: async (url) => {
        const known = useWebHostStore.getState().info ?? (await hostInfo().catch(() => null))
        if (!known?.avatars) return null
        return admin('avatars.load', { url }).catch(() => null)
      },
    },
    loginItem: {
      getStatus: async () => ({
        available: false,
        enabled: null,
        requiresApproval: false,
        error: null,
      }),
    },
    // A browser has no system dialog for the host's files, so the path is typed in the page.
    dialogs: {
      // Beside the project opened last, as projects tend to share a folder.
      openProject: async () => {
        const { activeProjects, useProjectsStore } = await import('@renderer/stores/projects')
        return askPath(
          'project',
          activeProjects(useProjectsStore.getState().projects)[0]?.path ?? null,
        )
      },
      chooseScratchRoot: (defaultPath = null) => askPath('scratchRoot', defaultPath ?? null),
      chooseRepository: (defaultPath = null) => askPath('project', defaultPath ?? null),
      chooseAgentFolder: () => askPath('agentFolder', null),
      chooseMcpbFile: () => Promise.resolve(null),
      chooseExtensionFile: () => Promise.resolve(null),
      droppedPath: () => null,
      choosePublishZip: () => Promise.resolve(null),
      choosePath: (kind, current = null) => askPath(kind, current),
      chooseMigrationFolder: (defaultPath = null) => askPath('folder', defaultPath ?? null),
      chooseMigrationPackage: (mode) => askPath(mode === 'file' ? 'file' : 'folder', null),
      chooseAgentBinary: (harnessId) =>
        askPath(
          'agentProgram',
          settings.current().agents[harnessId]?.binaryPath ?? null,
          async (path) =>
            settings.takeHost(await admin('settings.setAgentBinary', { harnessId, path })),
        ),
      useFoundBinary: async (harnessId, path) => {
        settings.takeHost(await admin('settings.setAgentBinary', { harnessId, path }))
      },
      chooseShell: () =>
        askPath('shell', settings.current().terminal.shellPath ?? null, async (path) =>
          settings.takeHost(await admin('settings.setShellPath', { path })),
        ),
      exportConversation: async (title, markdown) => {
        const name = `${safeName(title, 'conversation')}.md`
        downloadFile(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }), name)
        return true
      },
      exportUsage: async (name, format, content) => {
        const mime = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8'
        downloadFile(new Blob([content], { type: mime }), `${safeName(name, 'usage')}.${format}`)
        return true
      },
      exportBot: async (name, zip) => {
        downloadFile(new Blob([zip], { type: 'application/zip' }), name)
        return true
      },
      exportFile: async (name, content) => {
        const file = safeName(name, 'export.txt')
        downloadFile(new Blob([content], { type: 'application/octet-stream' }), file)
        return true
      },
      saveBotFile: async () => false,
    },
    // Paired devices can see debug mode and restart normally, but never turn debug mode on.
    debug: {
      get: async () => (await readDiagnostics())?.debug ?? DEBUG_OFF,
      restart: (debug) => {
        if (debug) return unsupported('restart in debug mode')
        return done(admin('diagnostics.restartNormally'))
      },
      onChanged: (listener) =>
        adminEvent('diagnostics.changed', (event) => listener(event.status.debug)),
    },
    // The browser draws this client; Kettu's own graphics belong to the desktop app.
    graphics: {
      get: async () => ({ acceleration: true, active: true, crashedLastRun: false }),
      setAcceleration: () => unsupported('change hardware acceleration'),
      dismissNotice: async () => {},
      restart: () => unsupported('restart Kettu'),
      reportLoad: () => {},
    },
    report: webReports(admin, {
      diagnosticsStatus: () => readDiagnostics(),
      onDiagnosticsChanged: (listener) =>
        adminEvent('diagnostics.changed', (event) => listener(event.status)),
      onDiagnosticsUpdate: syncWebDiagnostics,
      onRecorded: (span) => open({ kind: 'report-problem', span }),
    }),
    diagnostics: {
      clearVerbose: () => done(admin('diagnostics.clearVerbose')),
      // The host logs what a browser's requests do; the page keeps recent perf metrics in memory.
      recordActions: () => undefined,
      recordPerf: (records) => pushWebPerfRecords(records),
      isPerfSampling: async () => {
        const status = await readDiagnostics()
        return Boolean(
          status && (status.debug.on || status.recording !== null || status.perfRecording != null),
        )
      },
      onPerfSamplingChanged: (listener) =>
        adminEvent('diagnostics.changed', (event) =>
          listener(
            Boolean(
              event.status.debug.on ||
              event.status.recording !== null ||
              event.status.perfRecording != null,
            ),
          ),
        ),
      perfRecording: async () => (await readDiagnostics())?.perfRecording ?? null,
      recordPerfSession: async (on) => {
        if (on) {
          const status = await admin('diagnostics.startPerfRecording')
          await syncWebDiagnostics(status)
          return status.perfRecording ?? null
        }
        const result = await admin('diagnostics.stopPerfRecording')
        await syncWebDiagnostics(result.status)
        if (result.span) open({ kind: 'report-problem', span: result.span, perf: true })
        return null
      },
      onPerfRecording: (listener) =>
        adminEvent('diagnostics.changed', (event) => listener(event.status.perfRecording ?? null)),
    },
    storage: {
      scan: () => admin('storage.scan'),
      clean: (categories) => admin('storage.clean', { categories }),
    },
    shell: {
      showDataFolder: async () => copyPath((await hostInfo()).userDataPath),
      showItem: (path) => copyPath(path),
      locateItem: (path) => copyPath(path),
      openFile: () => unsupported('open files in another app'),
    },
    // The host's files open in apps on the host, which a browser cannot start.
    editors: {
      list: async () => ({ editors: [], last: null }),
      open: () => unsupported('open files in another app'),
      openDefault: () => unsupported('open files in another app'),
      choose: () => unsupported('open files in another app'),
    },
    media: {
      copyImage: async (source) => {
        let blob: Blob
        if (typeof source === 'string') {
          // The page's own policy keeps it from fetching a picture it holds as a blob.
          const held = blobOf(source)
          const response = held ? null : await fetch(source)
          if (response && !response.ok) {
            throw new Error(`Could not read image (${response.status})`)
          }
          blob = held ?? (await response!.blob())
        } else {
          blob = new Blob([source.bytes as Uint8Array<ArrayBuffer>], { type: source.mimeType })
        }
        const mimeType = (blob.type.split(';')[0] ?? '').trim().toLowerCase()
        if (mimeType === 'image/svg+xml') {
          const text = await blob.text()
          const supportsSvg =
            typeof ClipboardItem !== 'undefined' &&
            typeof ClipboardItem.supports === 'function' &&
            ClipboardItem.supports('image/svg+xml')
          if (supportsSvg) {
            try {
              await writeClipboardItem({
                'image/svg+xml': new Blob([text], { type: 'image/svg+xml' }),
                'text/plain': new Blob([text], { type: 'text/plain' }),
              })
              return
            } catch {
              // Fall back to plain SVG text if the browser refuses the SVG clipboard item.
            }
          }
          if (!(await copyText(text))) throw new ClipboardBlocked()
          return
        }
        const pngBlob = mimeType === 'image/png' ? blob : await rasterBlobToPng(blob)
        const itemBlob =
          pngBlob.type === 'image/png'
            ? pngBlob
            : new Blob([await pngBlob.arrayBuffer()], { type: 'image/png' })
        await writeClipboardItem({ 'image/png': itemBlob })
      },
      saveAs: async (source) => {
        if (typeof source === 'string') {
          const saved = await saveMedia(source, saveProgress)
          if (saved !== null) return saved
          downloadFile(blobOf(source) ?? (await (await fetch(source)).blob()), '')
        } else {
          const blob = new Blob([source.bytes as Uint8Array<ArrayBuffer>], {
            type: source.mimeType,
          })
          downloadFile(blob, source.name)
        }
        return true
      },
      reveal: () => unsupported('show files'),
      openExternal: () => unsupported('open files in another app'),
    },
    notifications: {
      test: async () => {
        const { i18n } = await import('@renderer/lib/i18n')
        const shown = await notifyTest(
          {
            notifications: browserNotifications(),
            settings: () => settings.current(),
            playThemeSound: (scenario) => tryPlayWebThemeSound(scenario, settings.current()),
          },
          {
            title: i18n.t('web:notifications.testTitle'),
            body: i18n.t(
              pushProblem() ? 'web:notifications.testBody' : 'web:notifications.testBodyPush',
            ),
          },
        )
        // Allowed just now, maybe: the host gets this browser's subscription.
        if (shown) void context.push?.sync()
        return shown
      },
      previewSound: async (sound, scenario) => {
        if (scenario && isPlayableNotificationSoundPreset(sound)) {
          if (await tryPlayWebThemeSound(scenario, settings.current())) return true
        }
        return playWebNotificationSound(sound)
      },
    },
    // A browser has no notch island: its switch shows only in the macOS app.
    island: {
      status: () => Promise.resolve({ state: 'off' }),
      retry: () => Promise.resolve(),
      onChanged: () => () => {},
      displays: () => Promise.resolve([]),
      onDisplaysChanged: () => () => {},
    },
    // Web 浏览器客户端不承载本机桌面原生插件（Tier 3）。
    nativePlugins: {
      list: async () => [],
      install: () => unsupported('install a native desktop plugin'),
      uninstall: () => unsupported('uninstall a native desktop plugin'),
      setEnabled: () => unsupported('toggle a native desktop plugin'),
      restart: () => unsupported('restart a native desktop plugin'),
      checkUpdates: async () => [],
      update: () => unsupported('update a native desktop plugin'),
      deferUpdate: () => unsupported('defer a native desktop plugin update'),
      rollback: () => unsupported('roll back a native desktop plugin'),
      onChanged: never,
    },
    updates: {
      getStatus: () => webUpdates.getStatus(),
      check: () => webUpdates.check(),
      download: () => webUpdates.download(),
      cancel: () => webUpdates.cancel(),
      restart: () => webUpdates.restart(),
      runningWork: () =>
        admin('updates.runningWork').catch(() => ({ sessions: [], terminals: [] })),
      restartConfirmed: () => webUpdates.restartConfirmed(),
      restartWhenIdle: () => webUpdates.restartWhenIdle(),
      cancelRestartWhenIdle: () => webUpdates.cancelRestartWhenIdle(),
      dismiss: () => done(admin('updates.dismiss')),
      skip: (version) => admin('updates.skip', { version }),
      releaseNotes: (version, options) =>
        admin(
          'updates.releaseNotes',
          options?.revalidate ? { version, revalidate: true } : { version },
        ),
      releaseNotesRange: async (version, options) => {
        const params: HostAdminParams<'updates.releaseNotesRange'> = {
          version,
          ...(options?.fromVersion !== undefined ? { fromVersion: options.fromVersion } : {}),
          ...(options?.revalidate ? { revalidate: true } : {}),
          ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        }
        try {
          return await admin('updates.releaseNotesRange', params)
        } catch (error) {
          // 兼容尚未升级的旧版宿主：若远端不支持范围方法，则优雅回退至单版本更新说明接口。
          const code =
            typeof error === 'object' && error !== null && 'code' in error
              ? String((error as { code?: unknown }).code)
              : ''
          const msg = formatPortErrorMessage(error)
          if (code === 'unknown_method' || /unknown method/i.test(msg)) {
            const single = await admin(
              'updates.releaseNotes',
              options?.revalidate ? { version, revalidate: true } : { version },
            )
            const toVersion = normalizeReleaseVersion(version) ?? single.version
            const rawFrom = options?.fromVersion
              ? normalizeReleaseVersion(options.fromVersion)
              : null
            const fromVersion =
              rawFrom && compareReleaseVersions(rawFrom, toVersion) < 0 ? rawFrom : null
            return {
              fromVersion,
              toVersion,
              releases: [single],
              ...(fromVersion ? { partial: true } : {}),
            }
          }
          throw error
        }
      },
      releaseNotesHighlight: async (version, options) => {
        try {
          return await admin('updates.releaseNotesHighlight', {
            version,
            lang: options.lang,
            theme: options.theme,
            ...(options.revalidate ? { revalidate: true } : {}),
          })
        } catch {
          return null
        }
      },
      betaStatus: async () => ({
        version: '',
        activeMinutes: 0,
        dismissedPrompt: false,
        signedIn: false,
        cloudEnabled: false,
        status: null,
      }),
      betaVote: () => unsupported('submit beta verification'),
      dismissBetaPrompt: async () => ({
        version: '',
        activeMinutes: 0,
        dismissedPrompt: true,
        snoozedUntilMinutes: null,
        signedIn: false,
        cloudEnabled: false,
        status: null,
      }),
      snoozeBetaPrompt: async () => ({
        version: '',
        activeMinutes: 0,
        dismissedPrompt: false,
        snoozedUntilMinutes: null,
        signedIn: false,
        cloudEnabled: false,
        status: null,
      }),
      onChanged: (listener) => webUpdates.onChanged(listener),
      onBetaChanged: () => () => {},
    },
    // Computer use drives the apps of the host; paired devices can only read its status.
    computer: {
      status: () => admin('computer.status'),
      requestPermission: () => unsupported('use the computer'),
      // The app's icon lies on the host, which the page cannot read; the label shows a generic one.
      appIcon: async () => null,
      pickApp: () => unsupported('use the computer'),
    },
    fileAccess: {
      status: async () => (await admin('computer.status')).fullDiskAccess ?? 'unknown',
      startRecovery: async () => null,
      restart: () => unsupported('restart Kettu'),
      openSettings: () => unsupported('open System Settings'),
      startAppDrag: async () => false,
    },
    browser: {
      show: () => unsupported('show the browser'),
      hide: async () => {},
      close: async () => {},
      newTab: () => unsupported('show the browser'),
      openTab: () => unsupported('show the browser'),
      restoreTab: () => unsupported('show the browser'),
      selectTab: () => unsupported('show the browser'),
      closeTab: () => unsupported('show the browser'),
      revokeTab: () => unsupported('show the browser'),
      setBounds: async () => {},
      navigate: () => unsupported('show the browser'),
      openLink: () => unsupported('show the browser'),
      back: () => unsupported('show the browser'),
      forward: () => unsupported('show the browser'),
      reload: () => unsupported('show the browser'),
      stop: () => unsupported('show the browser'),
      openExternal: () => unsupported('show the browser'),
      setPageSize: () => unsupported('show the browser'),
      setAnnotate: async () => false,
      find: async () => 0,
      stopFind: async () => {},
      focusPage: async () => {},
      setDevTools: async () => 'closed',
      setDevToolsBounds: async () => {},
      setResizing: async () => {},
      consoleErrors: async () => [],
      clearConsoleErrors: async () => {},
      freeze: async () => null,
      capture: async () => null,
      thaw: async () => {},
      freezeDevTools: async () => null,
      thawDevTools: async () => {},
      takeOver: () => unsupported('show the browser'),
      handBack: () => unsupported('show the browser'),
      releaseTakeover: async () => {},
      transfer: async () => false,
      answerAsk: () => unsupported('show the browser'),
      answerOrigin: () => unsupported('show the browser'),
      answerDialog: () => unsupported('show the browser'),
      acceptCertError: () => unsupported('show the browser'),
      revokeCertException: () => unsupported('show the browser'),
      allowedSites: async () => [],
      removeAllowedSite: () => unsupported('show the browser'),
      clearData: () => unsupported('show the browser'),
      siteIcons: async () => ({}),
      loadSiteIcon: async () => {},
      onSiteIcon: never,
      siteOpened: async () => {},
      setSessions: () => {},
      onState: never,
      onOpened: never,
      onAnnotated: never,
      onFindResult: never,
      onConsoleErrors: never,
      externalStatus: async () => ({
        connected: false,
        browserName: null,
        browserVersion: null,
        port: null,
        portPath: null,
        error: null,
        detectedBrowsers: [],
        extensionConnected: false,
        extensionInstances: [],
        nativeHostRegistered: false,
        nativeHostBrowsers: [],
        nativeHostPath: null,
        ipcPath: null,
      }),
      externalTest: () => unsupported('connect to a desktop browser'),
      externalDisconnect: async () => {},
      externalSessionState: async (sessionId) => ({
        sessionId,
        engine: 'builtin',
        connected: false,
        browserName: null,
        browserVersion: null,
        profileName: null,
        instanceId: null,
        control: { kind: 'idle' },
        agentTab: null,
        tabs: [],
        privateTabCount: 0,
        error: null,
      }),
      setSessionEngine: () => unsupported('switch the browser engine'),
      setSessionExtensionInstance: () => unsupported('select a browser extension profile'),
      externalChromeTabs: async () => [],
      externalShareTab: () => unsupported('share a Chrome tab'),
      externalRevokeTab: () => unsupported('revoke a Chrome tab'),
      externalFocusTab: () => unsupported('focus a Chrome tab'),
      externalCloseTab: () => unsupported('close a Chrome tab'),
      externalCloseAllTabs: () => unsupported('close Chrome tabs'),
      externalRegisterHost: () => unsupported('register the browser extension host'),
      externalSetDefaultInstance: () => unsupported('select the default browser profile'),
      externalPingInstance: async () => ({ ok: false, error: 'Unavailable in web client' }),
      setActiveSession: () => {},
      onExternalState: never,
      onExternalNotice: never,
      extensionUpdateStatus: async () => emptyBrowserExtensionUpdateStatus(),
      checkExtensionUpdates: async () => emptyBrowserExtensionUpdateStatus(),
      downloadExtensionUpdate: () => unsupported('download browser extension updates'),
      revealExtensionDownload: async () => false,
      dismissExtensionUpdate: async () => emptyBrowserExtensionUpdateStatus(),
      onExtensionUpdateChanged: never,
      onOpenExtensionUpdateDialog: never,
    },
    // Kettu's browser runs in the desktop app, so there is nothing to bring sign-ins into.
    signIns: {
      sources: async () => [],
      sites: () => unsupported('bring sign-ins'),
      bring: () => unsupported('bring sign-ins'),
      cancel: async () => {},
      brought: async () => [],
      remove: () => unsupported('bring sign-ins'),
      offer: async () => null,
      onChanged: never,
    },
    attachments: {
      // The page picks and reads files itself and sends their bytes.
      pick: async () => [],
      fromFiles: async (files) => files.map(() => null),
      fromClipboard: () => null,
    },
    agents: {
      request: ((method: string, params: unknown) =>
        mediaRequest(link, method, params) ??
        link.request(method, params)) as KettuApi['agents']['request'],
      onEvent: (listener) => link.onHostEvent((event) => listener(event as HostEvent)),
      onConnection: connectionListener,
      // Only the computer's own windows are told: to a browser a host that hangs is one that is away.
      onSilent: (listener) => {
        listener(null)
        return () => {}
      },
      // The link connects again by itself; a host that stopped its agent host starts it here.
      restart: async () => {
        link.wake()
        await admin('host.restart', { process: 'agent' })
      },
    },
    providers: {
      list: () =>
        link.request('providers.list', undefined) as ReturnType<KettuApi['providers']['list']>,
      get: (providerId) =>
        link.request('providers.get', { providerId }) as ReturnType<KettuApi['providers']['get']>,
      presets: (options) =>
        link.request('providers.presets', options) as ReturnType<KettuApi['providers']['presets']>,
      create: (input) =>
        link.request('providers.create', input) as ReturnType<KettuApi['providers']['create']>,
      update: (providerId, patch) =>
        link.request('providers.update', { providerId, patch }) as ReturnType<
          KettuApi['providers']['update']
        >,
      setKey: (providerId, apiKey) =>
        link.request('providers.setKey', { providerId, apiKey }) as ReturnType<
          KettuApi['providers']['setKey']
        >,
      confirmKey: (providerId, endpoints) =>
        link.request('providers.confirmKey', { providerId, endpoints }) as ReturnType<
          KettuApi['providers']['confirmKey']
        >,
      clearKey: (providerId) =>
        link.request('providers.clearKey', { providerId }) as ReturnType<
          KettuApi['providers']['clearKey']
        >,
      remove: (providerId) =>
        link.request('providers.remove', { providerId }) as ReturnType<
          KettuApi['providers']['remove']
        >,
      test: (input) =>
        link.request('providers.test', input) as ReturnType<KettuApi['providers']['test']>,
      refreshBalance: (providerId) =>
        link.request('providers.refreshBalance', { providerId }) as ReturnType<
          KettuApi['providers']['refreshBalance']
        >,
      syncModels: (providerId) =>
        link.request('providers.syncModels', { providerId }) as ReturnType<
          KettuApi['providers']['syncModels']
        >,
      applyModelSync: (input) =>
        link.request('providers.applyModelSync', input) as ReturnType<
          KettuApi['providers']['applyModelSync']
        >,
      refreshModels: (input) =>
        link.request('providers.refreshModels', input) as ReturnType<
          KettuApi['providers']['refreshModels']
        >,
      discover: (input) =>
        link.request('providers.discover', input) as ReturnType<KettuApi['providers']['discover']>,
      import: (input) =>
        link.request('providers.import', input) as ReturnType<KettuApi['providers']['import']>,
      onChanged: (listener) =>
        link.onHostEvent((event) => {
          if ((event as HostEvent).type === 'providers.changed') listener()
        }),
    },
    agentProviders: {
      listAll: () =>
        link.request('agentProviders.listAll', undefined) as ReturnType<
          KettuApi['agentProviders']['listAll']
        >,
      get: (agentId) =>
        link.request('agentProviders.get', { agentId }) as ReturnType<
          KettuApi['agentProviders']['get']
        >,
      setSelected: (agentId, selections) =>
        link.request('agentProviders.setSelected', { agentId, selections }) as ReturnType<
          KettuApi['agentProviders']['setSelected']
        >,
      updateBinding: (agentId, binding) =>
        link.request('agentProviders.updateBinding', { agentId, binding }) as ReturnType<
          KettuApi['agentProviders']['updateBinding']
        >,
      disconnect: (agentId, providerId) =>
        link.request('agentProviders.disconnect', { agentId, providerId }) as ReturnType<
          KettuApi['agentProviders']['disconnect']
        >,
      setDefault: (agentId, choice) =>
        link.request('agentProviders.setDefault', { agentId, choice }) as ReturnType<
          KettuApi['agentProviders']['setDefault']
        >,
      setOfficialDisabled: (agentId, disabled) =>
        link.request('agentProviders.setOfficialDisabled', { agentId, disabled }) as ReturnType<
          KettuApi['agentProviders']['setOfficialDisabled']
        >,
      discover: (agentId) =>
        link.request('agentProviders.discover', { agentId }) as ReturnType<
          KettuApi['agentProviders']['discover']
        >,
      importDiscovered: (input) =>
        link.request('agentProviders.import', input) as ReturnType<
          KettuApi['agentProviders']['importDiscovered']
        >,
      onChanged: (listener) =>
        link.onHostEvent((event) => {
          const e = event as HostEvent
          if (e.type === 'agentProviders.changed') listener(e.agentId)
        }),
    },
    terminals: {
      request: ((method: string, params: unknown) =>
        link.request(method, params)) as KettuApi['terminals']['request'],
      onEvent: (listener) => link.onTerminalEvent((event) => listener(event as TerminalEvent)),
      onConnection: connectionListener,
      restart: async () => {
        link.wake()
        await admin('host.restart', { process: 'terminal' })
      },
      running: async () => true,
    },
    devices: {
      // Over the channel frames, screenshots and frame pictures are base64; the page gets them
      // as ArrayBuffers.
      request: (async (method: string, params: unknown) => {
        const result = await link.request(method, params)
        const png = (result as { png?: unknown } | null)?.png
        if (typeof png === 'string') return { ...(result as object), png: fromBase64(png) }
        const frame = (result as { frame?: { images?: unknown } | null } | null)?.frame
        if (frame && Array.isArray(frame.images)) {
          const images = frame.images.map(
            (image: { png?: unknown; button?: { down?: unknown } }) => ({
              ...image,
              png: typeof image.png === 'string' ? fromBase64(image.png) : image.png,
              ...(image.button && {
                button: {
                  ...image.button,
                  down:
                    typeof image.button.down === 'string' ? fromBase64(image.button.down) : null,
                },
              }),
            }),
          )
          return { ...(result as object), frame: { ...frame, images } }
        }
        return result
      }) as KettuApi['devices']['request'],
      onEvent: (listener) =>
        link.onDeviceEvent((event) => {
          const frame = event as DeviceEvent
          if (frame.type === 'device.frame' && typeof (frame.data as unknown) === 'string') {
            listener({ ...frame, data: fromBase64(frame.data as unknown as string) })
          } else {
            listener(frame)
          }
        }),
      onConnection: connectionListener,
      restart: async () => {
        link.wake()
      },
      onOpened: never,
      saveCapture: async (device, kind, data) => {
        downloadFile(new Blob([data]), `${safeName(device, 'Device')}.${kind}`)
        return null
      },
    },
    remoteDesktop: {
      request: (async (method: string, params: unknown) => {
        if (isRemoteDesktopLocalMethod(method)) {
          throw new Error(
            'This Remote Desktop action is only available locally on the host computer',
          )
        }
        return link.request(method, params)
      }) as KettuApi['remoteDesktop']['request'],
      onEvent: (listener) =>
        link.onRemoteDesktopEvent((event) => {
          const rdEvent = event as RemoteDesktopEvent
          if (rdEvent.type === 'remoteDesktop.frame' && typeof rdEvent.data === 'string') {
            listener({ ...rdEvent, data: new Uint8Array(fromBase64(rdEvent.data)) })
          } else {
            listener(rdEvent)
          }
        }),
      onConnection: connectionListener,
      ...(context.dataLane
        ? {
            openBinaryViewer: (hostId, params) => {
              const at = hostId === null ? link : pool?.linkOf(hostId)
              const lane = hostId === null ? context.dataLane : pool?.dataLaneOf(hostId)
              // Another computer that is gone is never swapped for the page's own.
              if (!at || !lane) return goneViewer()
              return openWebRemoteDesktopBinaryViewer(
                at,
                lane,
                context.officialRelayOnly === true,
                params,
              )
            },
          }
        : {}),
    },
  }
}

/** The viewer of a computer the page no longer knows, which says so and shows nothing. */
function goneViewer(): RemoteDesktopBinaryViewerHandle {
  return {
    send: () => {},
    onMessage: (listener) => {
      const timer = setTimeout(() =>
        listener({
          type: 'error',
          error: { code: 'host_offline', message: 'The host is not connected' },
        }),
      )
      return () => clearTimeout(timer)
    },
    close: () => {},
  }
}

function webViewerErrorOf(error: unknown): RemoteDesktopViewerError {
  if (error instanceof PortRequestError) {
    const data =
      error.data && typeof error.data === 'object' && !Array.isArray(error.data)
        ? (error.data as Record<string, unknown>)
        : null
    return {
      code: error.code,
      message: error.message,
      ...(data?.officialRelayRestricted === true ? { officialRelayRestricted: true } : {}),
      ...(typeof data?.p2pReason === 'string' ? { p2pReason: data.p2pReason } : {}),
      ...(typeof data?.retryAfterMs === 'number' && data.retryAfterMs > 0
        ? { retryAfterMs: data.retryAfterMs }
        : {}),
    }
  }
  return {
    code: 'unavailable',
    message: error instanceof Error && error.message ? error.message : 'Remote Desktop failed',
  }
}

function openWebRemoteDesktopBinaryViewer(
  link: HostLink,
  dataLane: WebDataLane,
  officialRelayOnly: boolean,
  params?: RemoteDesktopBinaryViewerOpenParams,
): RemoteDesktopBinaryViewerHandle {
  const aborting = new AbortController()
  const listeners = new Set<(message: RemoteDesktopViewerInbound) => void>()
  const queuedInbound: RemoteDesktopViewerInbound[] = []
  const queuedOutbound: RemoteDesktopViewerToHostControl[] = []
  let controlStream: MuxStream | null = null
  let videoStream: MuxStream | null = null
  let activeRoute: RemoteDesktopRouteKind | undefined
  let receivedServerClose = false
  let closed = false

  const emit = (message: RemoteDesktopViewerInbound): void => {
    if (closed) return
    if (listeners.size === 0) {
      if (queuedInbound.length < 256) queuedInbound.push(message)
      return
    }
    for (const listener of [...listeners]) listener(message)
  }

  const cleanup = (): void => {
    if (closed) return
    closed = true
    aborting.abort(new Error('Viewer closed'))
    queuedInbound.length = 0
    queuedOutbound.length = 0
    const ctrl = controlStream
    const vid = videoStream
    controlStream = null
    videoStream = null
    if (vid && !vid.closed) void vid.cancel().catch(() => {})
    if (ctrl && !ctrl.closed) void ctrl.cancel().catch(() => {})
  }

  const writeControl = (message: RemoteDesktopViewerToHostControl): void => {
    if (closed) return
    if (!controlStream || controlStream.closed) {
      if (queuedOutbound.length < 128) queuedOutbound.push(message)
      return
    }
    try {
      void controlStream.write(encodeRemoteDesktopControlMessage(message)).catch(() => {})
    } catch {
      // Ignore malformed outbound control frames.
    }
  }

  void (async () => {
    // Yield one microtask so callers registering `onMessage` immediately after
    // `openBinaryViewer()` always receive synchronous fallback/phase events before `cleanup()`.
    await Promise.resolve()
    if (closed) return

    const canFallbackToControlRpc = (): boolean => {
      if (officialRelayOnly) return false
      const state = link.state
      return state.kind === 'connected' && !state.welcome.features.includes(DATA_LANE_FEATURE)
    }
    const fallbackRoute = (): RemoteDesktopRouteKind =>
      dataLane.routeKind ?? dataLane.directRouteKind ?? 'direct'

    if (canFallbackToControlRpc()) {
      emit({
        type: 'fallback-rpc',
        routeKind: fallbackRoute(),
      })
      cleanup()
      return
    }

    emit({
      type: 'phase',
      phase: officialRelayOnly ? 'p2p' : 'connecting',
    })

    const viewerId = `rd_${randomId().replaceAll('-', '').slice(0, 16)}`
    const controlMeta: Record<string, unknown> = {
      viewerId,
      mode: params?.mode ?? 'control',
      ...(params?.takeOver === true ? { takeOver: true } : {}),
      ...(params?.quality ? { quality: params.quality } : {}),
      ...(params?.codec ? { codec: params.codec } : {}),
      ...(typeof params?.displayIndex === 'number' ? { displayIndex: params.displayIndex } : {}),
      ...(typeof params?.mapPrimaryModifier === 'boolean'
        ? { mapPrimaryModifier: params.mapPrimaryModifier }
        : {}),
      ...(typeof params?.localCursor === 'boolean' ? { localCursor: params.localCursor } : {}),
      ...(params?.clipboard === true ? { clipboard: true } : {}),
    }

    let openedControl: Awaited<ReturnType<WebDataLane['openStream']>>
    try {
      openedControl = await dataLane.openStream(
        {
          kind: 'plugin',
          pluginId: REMOTE_DESKTOP_ID,
          channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
        },
        {
          meta: controlMeta,
          initWindow: 262_144,
          signal: aborting.signal,
          ...(params?.bypassP2pBackoff ? { bypassP2pBackoff: true } : {}),
        },
      )
    } catch (error) {
      if (closed || aborting.signal.aborted) return
      if (
        error instanceof PortRequestError &&
        error.code === 'unavailable' &&
        canFallbackToControlRpc()
      ) {
        emit({ type: 'fallback-rpc', routeKind: fallbackRoute() })
        cleanup()
        return
      }
      emit({ type: 'error', error: webViewerErrorOf(error) })
      cleanup()
      return
    }

    if (closed) {
      void openedControl.stream.cancel().catch(() => {})
      return
    }

    controlStream = openedControl.stream
    activeRoute = openedControl.routeKind

    const controlDecoder = new RemoteDesktopControlDecoder()
    controlStream.onData((chunk) => {
      controlStream?.consume(chunk.byteLength)
      const decoded = controlDecoder.push(chunk)
      if (!decoded.ok) return
      for (const raw of decoded.messages) {
        if (!raw || typeof raw !== 'object') continue
        const msg = raw as RemoteDesktopHostToViewerControl
        if (msg.type === 'session.closed') receivedServerClose = true
        emit({ type: 'control', message: msg })
      }
    })
    controlStream.onClose(() => {
      if (closed) return
      if (!receivedServerClose) {
        emit({
          type: 'closed',
          transportDropped: true,
          ...(activeRoute ? { routeKind: activeRoute } : {}),
        })
      }
      cleanup()
    })

    for (const queued of queuedOutbound.splice(0)) writeControl(queued)

    try {
      const openedVideo = await dataLane.openStream(
        {
          kind: 'plugin',
          pluginId: REMOTE_DESKTOP_ID,
          channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
        },
        {
          meta: { viewerId },
          initWindow: 1_048_576,
          signal: aborting.signal,
        },
      )
      videoStream = openedVideo.stream
    } catch (error) {
      if (closed || aborting.signal.aborted) return
      emit({ type: 'error', error: webViewerErrorOf(error) })
      cleanup()
      return
    }

    if (closed) {
      void videoStream.cancel().catch(() => {})
      return
    }

    const videoDecoder = new RemoteDesktopVideoStreamDecoder()
    videoStream.onData((chunk) => {
      videoStream?.consume(chunk.byteLength)
      const decoded = videoDecoder.push(chunk)
      if (!decoded.ok) return
      for (const packet of decoded.packets) {
        emit({ type: 'video', packet })
      }
    })
    videoStream.onClose(() => {
      if (closed) return
      if (!receivedServerClose) {
        emit({
          type: 'closed',
          transportDropped: true,
          ...(activeRoute ? { routeKind: activeRoute } : {}),
        })
      }
      cleanup()
    })

    emit({ type: 'phase', phase: 'live', routeKind: activeRoute })
  })()

  return {
    send(message) {
      writeControl(message)
    },
    onMessage(listener) {
      listeners.add(listener)
      if (queuedInbound.length > 0) {
        for (const msg of queuedInbound.splice(0)) {
          if (closed || !listeners.has(listener)) break
          listener(msg)
        }
      }
      return () => {
        listeners.delete(listener)
      }
    },
    close() {
      cleanup()
    },
  }
}

function fromBase64(text: string): ArrayBuffer {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}
