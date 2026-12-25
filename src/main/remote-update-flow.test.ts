import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BusySession, BusyTerminal } from '@shared/host-control'
import type { HostAdminEvent } from '@shared/remote/host-admin'
import type { RemoteStatus } from '@shared/remote/status'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import type { UpdateBusySummary, UpdateStatus } from '@shared/updates'
import type { AppStateStore } from './app-state'
import { readUpdateHandoff } from './update-handoff'
import type { WindowsInstallOptions, WindowsInstallResult } from './windows-installer'
import type {
  DetectWindowsLockedFilesOptions,
  WindowsLockedFilesCheckResult,
} from './windows-locked-files'

class FakeCancellationToken extends EventEmitter {
  cancelled = false
  cancel(): void {
    this.cancelled = true
    this.emit('cancel')
  }
  dispose(): void {}
}

class FakeAutoUpdater extends EventEmitter {
  logger: unknown = null
  allowPrerelease = false
  allowDowngrade = false
  autoDownload = true
  autoInstallOnAppQuit = true
  disableDifferentialDownload = false
  disableWebInstaller = false
  netSession = { setProxy: vi.fn(async () => {}) }
  setFeedURL = vi.fn()
  checkForUpdates = vi.fn(async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: '0.1.29', files: [] },
  }))
  downloadUpdate = vi.fn<(token?: FakeCancellationToken) => Promise<string[]>>(async () => [])
  quitAndInstall = vi.fn()
  installerPath: string | null = null
  installDirectory: string | null = null
  downloadedUpdateHelper: {
    file?: string | null
    packageFile?: string | null
    downloadedFileInfo?: { isAdminRightsRequired?: boolean } | null
    clear?: () => Promise<void>
  } | null = null
}

const mockState = vi.hoisted(() => ({
  appEmitter: null as EventEmitter | null,
  squirrel: null as EventEmitter | null,
  autoUpdater: null as FakeAutoUpdater | null,
  quit: vi.fn(),
  hide: vi.fn(),
  relaunch: vi.fn(),
  showMessageBox: vi.fn<(...args: unknown[]) => Promise<{ response: number }>>(async () => ({
    response: 1,
  })),
  sendEvent: vi.fn(),
  broadcast: vi.fn(),
  currentWindow: null as unknown,
  allWindows: [] as unknown[],
  appWindows: [] as unknown[],
}))

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  const emitter = (mockState.appEmitter ??= new Emitter())
  const squirrel = (mockState.squirrel ??= new Emitter())
  const app = Object.assign(emitter, {
    name: 'Kettu',
    isPackaged: true,
    getVersion: () => '0.1.28',
    getPath: () => '/tmp/kettu-test',
    quit: (...args: unknown[]) => mockState.quit(...args),
    hide: (...args: unknown[]) => mockState.hide(...args),
    relaunch: (...args: unknown[]) => mockState.relaunch(...args),
    commandLine: {
      hasSwitch: () => false,
      getSwitchValue: () => '',
    },
  })
  return {
    app,
    autoUpdater: squirrel,
    BrowserWindow: {
      getAllWindows: () => mockState.allWindows,
      getFocusedWindow: () => null,
    },
    dialog: {
      showMessageBox: (...args: unknown[]) => mockState.showMessageBox(...args),
    },
    shell: {
      openPath: vi.fn(async () => ''),
    },
  }
})

vi.mock('./auto-updater', () => ({
  loadAutoUpdater: async () => ({
    autoUpdater: mockState.autoUpdater!,
    CancellationToken: FakeCancellationToken,
    Provider: class {},
  }),
}))

vi.mock('./update-provider', () => ({
  sourcesProvider: () => class {},
}))

vi.mock('./update-http', () => ({
  abandonUpdaterDownloadAttempt: vi.fn(),
  guardUpdaterHttpExecutor: vi.fn(),
  isCancellationError: (error: unknown) =>
    error instanceof Error && error.constructor?.name === 'CancellationError',
}))

vi.mock('./events', () => ({
  broadcast: (...args: unknown[]) => mockState.broadcast(...args),
  sendEvent: (...args: unknown[]) => mockState.sendEvent(...args),
}))

vi.mock('./window', () => ({
  appWindows: () => mockState.appWindows,
  currentWindow: () => mockState.currentWindow,
  hideOnClose: vi.fn(),
  hidesOnClose: () => false,
  isHiddenOnClose: () => false,
}))

vi.stubEnv('MAIN_VITE_UPDATE_MODE', 'install')
vi.stubEnv('APPIMAGE', '/tmp/Kettu.AppImage')

const { HostAdmin } = await import('./host-admin')
const { QuitFlow } = await import('./quit')
const { nextState } = await import('./update-state')
const { Updater } = await import('./updater')
const { queryUtilityHostBusy } = await import('./utility-host-core')

const DEVICE_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const DEVICE_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

const BUSY_SESSION: BusySession = {
  sessionId: 'sess-1',
  agentId: 'codex',
  title: 'Build feature',
  turnStartedAt: 1_700_000_000_000,
  background: null,
}

const BUSY_TERMINAL: BusyTerminal = {
  id: 'term-1',
  projectPath: '/work/app',
  title: 'pnpm test',
}

function makeSettings(overrides?: Partial<SettingsFile['general']>): SettingsFile {
  return {
    ...DEFAULT_SETTINGS,
    onboarding: { done: true, step: 'welcome' },
    general: {
      ...DEFAULT_SETTINGS.general,
      confirmQuitWhileRunning: true,
      ...overrides,
    },
    updates: {
      ...DEFAULT_SETTINGS.updates,
      automatic: 'notify',
    },
  }
}

function makeAppState(): AppStateStore {
  return {
    get: () => ({
      lastRunVersion: '0.1.28',
      dismissedUpdate: null,
      skippedUpdate: null,
      updateAfterMove: null,
      updateSources: null,
      notifiedUpdate: null,
      askedClients: [],
      windowsPinnedAppId: null,
      rolloutSeed: '0123456789abcdef0123456789abcdef',
      versionActiveMinutes: null,
      dismissedBetaPromptVersion: null,
    }),
    ensureRolloutSeed: () => '0123456789abcdef0123456789abcdef',
    update: vi.fn(),
  } as unknown as AppStateStore
}

function makeRemoteStatus(
  devices: { id: string; name: string }[],
  state: RemoteStatus['state'] = 'on',
): RemoteStatus {
  return {
    state,
    hostName: 'Test Host',
    systemName: 'Test-Host',
    devices: devices.map((d) => ({
      id: d.id,
      name: d.name,
      model: 'iPhone',
      kind: 'ios',
      platform: 'iOS 26.1',
      addedAt: 1,
      lastConnectedAt: 1,
      publicKey: 'k',
      account: null,
    })),
    online: devices.map((d) => d.id),
    plainTextKey: false,
    direct: { state: 'off' },
    relay: { state: 'off' },
    ownRelayKeyEnd: null,
    account: null,
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve()
  }
}

function makeFakeWindow(options?: { fullScreen?: boolean; id?: number }) {
  const wc = Object.assign(new EventEmitter(), {
    id: options?.id ?? 101,
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    isCrashed: () => false,
  })
  let visible = true
  const hide = vi.fn(() => {
    visible = false
  })
  const show = vi.fn(() => {
    visible = true
  })
  return Object.assign(new EventEmitter(), {
    webContents: wc,
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => visible,
    isFullScreen: () => options?.fullScreen === true,
    restore: vi.fn(),
    show,
    hide,
    focus: vi.fn(),
    close: vi.fn(),
  })
}

interface HarnessOptions {
  platform?: 'darwin' | 'win32' | 'linux'
  checkBundleWritable?: () => Promise<void>
  sessions?: BusySession[]
  terminals?: BusyTerminal[]
  devices?: { id: string; name: string }[]
  canUpdateDevice?: (deviceId: string) => boolean
  runWindowsInstaller?: (options: WindowsInstallOptions) => Promise<WindowsInstallResult>
  checkWindowsLockedFiles?: (
    options: DetectWindowsLockedFilesOptions,
  ) => Promise<WindowsLockedFilesCheckResult>
  confirmQuitWhileRunning?: boolean
  automatic?: SettingsFile['updates']['automatic']
  waitableSessions?: (timeoutMs?: number) => Promise<number | null>
  busyTerminals?: (timeoutMs?: number) => Promise<number | null>
  confirmationBusyWork?: (timeoutMs?: number) => Promise<UpdateBusySummary | null>
  isInitiatorOnline?: (deviceId: string) => boolean
  confirmationPollMs?: number
  confirmationTimeoutMs?: number
  initiatorOfflineGraceMs?: number
  waitBusyStallMs?: number
  userDataDir?: string
  now?: () => number
}

function createHarness(options: HarnessOptions = {}) {
  const events: { event: HostAdminEvent; deviceId: string | null }[] = []
  const order: string[] = []
  let busySessions = [...(options.sessions ?? [])]
  let busyTerminals = [...(options.terminals ?? [])]
  let remote = makeRemoteStatus(
    options.devices ?? [
      { id: DEVICE_A, name: 'iPhone A' },
      { id: DEVICE_B, name: 'iPhone B' },
    ],
  )
  const settings = makeSettings({
    confirmQuitWhileRunning: options.confirmQuitWhileRunning ?? true,
  })
  if (options.automatic) settings.updates.automatic = options.automatic
  const captureUpdateResume = vi.fn(async () => {
    order.push('captureUpdateResume')
  })
  const clearUpdateResume = vi.fn(async () => {
    order.push('clearUpdateResume')
  })
  const shutDown = vi.fn(async () => {
    order.push('shutDown')
  })
  const onExitCommitted = vi.fn(() => {
    order.push('onExitCommitted')
  })
  const onCleanExit = vi.fn(() => {
    order.push('onCleanExit')
  })
  const flushRemoteEvents = vi.fn(async () => {
    order.push('flushRemoteEvents')
  })

  const refs: {
    quit?: InstanceType<typeof QuitFlow>
    admin?: InstanceType<typeof HostAdmin>
  } = {}

  const updater = new Updater({
    appState: makeAppState(),
    settings: () => settings,
    platform: options.platform ?? 'darwin',
    ...(options.checkBundleWritable ? { checkBundleWritable: options.checkBundleWritable } : {}),
    requestRestart: (confirmed, resumeAfterUpdate = true, reqOptions) =>
      refs.quit!.request('update', confirmed, resumeAfterUpdate, reqOptions),
    clearUpdateResume,
    waitableSessions:
      options.waitableSessions ??
      (async () => busySessions.filter((s) => s.turnStartedAt !== null).length),
    busyTerminals: options.busyTerminals ?? (async () => busyTerminals.length),
    confirmationBusyWork:
      options.confirmationBusyWork ??
      ((timeoutMs) => refs.quit!.confirmationBusySummary(timeoutMs)),
    requestMove: (reqOptions) => refs.quit!.request('move', false, false, reqOptions),
    respondUpdateConfirmation: (requestId, action, by) =>
      refs.quit!.respondUpdate(requestId, action, by),
    cancelPendingUpdateConfirmation: (requestId, code) =>
      refs.quit!.cancelPendingUpdate(requestId, code),
    clearPendingUpdateConfirmation: (requestId) => refs.quit!.clearPendingUpdate(requestId),
    isInitiatorOnline: options.isInitiatorOnline ?? ((id) => remote.online.includes(id)),
    confirmationPollMs: options.confirmationPollMs,
    confirmationTimeoutMs: options.confirmationTimeoutMs,
    initiatorOfflineGraceMs: options.initiatorOfflineGraceMs,
    waitBusyStallMs: options.waitBusyStallMs,
    flushRemoteEvents,
    runWindowsInstaller: options.runWindowsInstaller,
    checkWindowsLockedFiles: options.checkWindowsLockedFiles,
    userDataDir: options.userDataDir,
    now: options.now,
    changed: (status) => {
      refs.admin?.updatesChanged(status)
    },
  })

  const quit = new QuitFlow({
    settings: () => settings,
    busySessions: async () => busySessions,
    busyTerminals: async () => busyTerminals,
    captureUpdateResume,
    clearUpdateResume,
    onExitCommitted,
    shutDown,
    onCleanExit,
    installUpdate: async () => {
      order.push('installUpdate')
      await updater.installNow()
    },
    moveApp: () => updater.moveNow(),
    restartWhenIdle: (initiator, requestId, busy) => {
      void updater.restartWhenIdle(initiator, requestId, busy)
    },
    updateVersion: () => updater.targetVersion(),
    onUpdateConfirmation: (confirmation) => updater.handleUpdateConfirmation(confirmation),
    onUpdateCancelled: (info) => updater.handleUpdateCancelled(info),
    onUpdateRestarting: (info) => updater.prepareRestartForInstall(info),
  })
  refs.quit = quit

  const admin = new HostAdmin({
    settings: { get: () => settings, update: vi.fn() } as never,
    agentFolders: {} as never,
    platform: options.platform ?? 'darwin',
    remote: {
      pendingDiscovery: () => null,
      closePairing: vi.fn(),
    } as never,
    remoteStatus: () => remote,
    info: async () => ({}) as never,
    restart: vi.fn(),
    sharing: null,
    updates: updater,
    canUpdateDevice: options.canUpdateDevice,
    themes: {} as never,
    marketKeys: {} as never,
    thumbnail: null,
    png: null,
    send: (event, deviceId) => {
      events.push({ event, deviceId })
    },
  })
  refs.admin = admin

  const updateEvents = (): UpdateStatus[] =>
    events
      .filter((entry) => entry.event.type === 'updates.changed')
      .map((entry) => (entry.event as Extract<HostAdminEvent, { type: 'updates.changed' }>).status)

  return {
    updater,
    quit,
    admin,
    events,
    updateEvents,
    order,
    captureUpdateResume,
    clearUpdateResume,
    onExitCommitted,
    shutDown,
    onCleanExit,
    flushRemoteEvents,
    setBusySessions: (next: BusySession[]) => {
      busySessions = next
    },
    setBusyTerminals: (next: BusyTerminal[]) => {
      busyTerminals = next
    },
    setRemoteStatus: (next: RemoteStatus) => {
      remote = next
      admin.remoteChanged(next)
    },
  }
}

async function makeUpdateReady(updater: InstanceType<typeof Updater>, version = '0.1.29') {
  await updater.check()
  mockState.autoUpdater!.emit('update-downloaded', { version, releaseNotes: null })
  mockState.squirrel?.emit('update-downloaded')
  await flushMicrotasks()
}

describe('Remote update lifecycle & authorization flow (#2786)', () => {
  beforeEach(() => {
    mockState.appEmitter?.removeAllListeners()
    mockState.squirrel?.removeAllListeners()
    mockState.autoUpdater = new FakeAutoUpdater()
    mockState.quit.mockReset()
    mockState.hide.mockReset()
    mockState.relaunch.mockReset()
    mockState.showMessageBox.mockReset()
    mockState.showMessageBox.mockResolvedValue({ response: 1 })
    mockState.sendEvent.mockReset()
    mockState.broadcast.mockReset()
    mockState.currentWindow = null
    mockState.allWindows = []
    mockState.appWindows = []
  })

  it('returns immediate accepted/downloading status from updates.download without racing updateWaiters, then syncs progress and confirmation', async () => {
    const h = createHarness({ sessions: [BUSY_SESSION] })
    await h.updater.check()
    mockState.autoUpdater!.emit('update-available', { version: '0.1.29', files: [] })

    let resolveDownload!: () => void
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          resolveDownload = () => resolve([])
        }),
    )

    const answer = await h.admin.answer(DEVICE_A, 'updates.download', undefined)
    expect('result' in answer).toBe(true)
    const status = (answer as { result: UpdateStatus }).result
    expect(status.state).toMatchObject({ kind: 'downloading', version: '0.1.29', manual: true })
    expect(status.phase).toBe('downloading')
    expect(status.progress).toBe(0)
    expect(status.requestId).toBeTruthy()
    expect(status.initiator).toEqual({
      kind: 'remote',
      deviceId: DEVICE_A,
      deviceName: 'iPhone A',
    })
    // Accepted was broadcast before download-started transitioned to downloading.
    expect(h.updateEvents().map((s) => s.phase)).toContain('accepted')

    mockState.autoUpdater!.emit('download-progress', { percent: 45 })
    expect(h.updater.getStatus().progress).toBe(45)

    // Download completes -> automatically initiates restart -> enters awaiting_confirmation for DEVICE_A.
    mockState.autoUpdater!.emit('update-downloaded', { version: '0.1.29', releaseNotes: null })
    mockState.squirrel?.emit('update-downloaded')
    resolveDownload()
    await flushMicrotasks()

    const pending = h.updater.getStatus()
    expect(pending.phase).toBe('awaiting_confirmation')
    expect(pending.confirmation).toMatchObject({
      requestId: status.requestId,
      version: '0.1.29',
      initiator: { kind: 'remote', deviceId: DEVICE_A, deviceName: 'iPhone A' },
      busy: { sessions: 1, waitableSessions: 1, terminals: 0, unsavedFiles: 0 },
      choices: ['now', 'whenIdle', 'cancel'],
    })
    // Must not block on a native Electron dialog when triggered remotely with no window.
    expect(mockState.showMessageBox).not.toHaveBeenCalled()
  })

  it('records failed and cancelled outcomes cleanly during download', async () => {
    const h = createHarness()
    await h.updater.check()
    mockState.autoUpdater!.emit('update-available', { version: '0.1.29', files: [] })

    mockState.autoUpdater!.downloadUpdate.mockRejectedValueOnce(new Error('network timeout'))
    const started = await h.admin.answer(DEVICE_A, 'updates.download', undefined)
    expect('result' in started).toBe(true)
    await flushMicrotasks()

    const failed = h.updater.getStatus()
    expect(failed.phase).toBe('failed')
    expect(failed.outcome).toMatchObject({
      kind: 'failed',
      code: 'download_failed',
      message: 'network timeout',
    })

    // Re-offer and cancel via updates.cancel.
    mockState.autoUpdater!.emit('update-available', { version: '0.1.29', files: [] })
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
      (token?: FakeCancellationToken) =>
        new Promise<string[]>((_, reject) => {
          token?.once('cancel', () => reject(new Error('cancelled')))
        }),
    )
    await h.admin.answer(DEVICE_A, 'updates.download', undefined)
    const cancelledAnswer = await h.admin.answer(DEVICE_A, 'updates.cancel', undefined)
    expect('result' in cancelledAnswer).toBe(true)
    await flushMicrotasks()

    const cancelled = h.updater.getStatus()
    expect(cancelled.state).toMatchObject({ kind: 'available', version: '0.1.29' })
    expect(cancelled.phase).toBe('cancelled')
    expect(cancelled.outcome).toMatchObject({
      kind: 'cancelled',
      code: 'user_cancelled',
      by: 'remote',
    })
  })

  it('enforces strict initiator, requestId, and permission checks on updates.confirm', async () => {
    let deviceAAllowed = true
    const h = createHarness({
      sessions: [BUSY_SESSION],
      canUpdateDevice: (id) => (id === DEVICE_A ? deviceAAllowed : true),
    })
    await makeUpdateReady(h.updater)

    const restartAnswer = await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
    expect('result' in restartAnswer).toBe(true)
    expect((restartAnswer as { result: UpdateStatus }).result.phase).toBe('accepted')
    await flushMicrotasks()

    const awaiting = h.updater.getStatus()
    expect(awaiting.phase).toBe('awaiting_confirmation')
    const requestId = awaiting.confirmation!.requestId

    // 1. Different paired device is rejected with forbidden.
    const wrongCaller = await h.admin.answer(DEVICE_B, 'updates.confirm', {
      requestId,
      action: 'now',
    })
    expect(wrongCaller).toEqual({
      error: {
        code: 'forbidden',
        message: expect.any(String),
      },
    })
    // Wrong caller cannot cancel via updates.cancel either.
    const wrongCancel = await h.admin.answer(DEVICE_B, 'updates.cancel', undefined)
    expect(wrongCancel).toEqual({
      error: {
        code: 'forbidden',
        message: expect.any(String),
      },
    })

    // 2. Wrong / stale requestId is rejected with conflict.
    const stale = await h.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId: 'stale-request-id',
      action: 'now',
    })
    expect(stale).toEqual({
      error: {
        code: 'conflict',
        message: expect.any(String),
      },
    })

    // 3. Invalid action is rejected with invalid_params.
    const badAction = await h.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId,
      action: 'later',
    })
    expect(badAction).toEqual({
      error: {
        code: 'invalid_params',
        message: expect.any(String),
      },
    })

    // 4. Revoked update permission rejects the initiating device with forbidden.
    deviceAAllowed = false
    const revoked = await h.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId,
      action: 'now',
    })
    expect(revoked).toEqual({
      error: {
        code: 'forbidden',
        message: expect.any(String),
      },
    })
    expect(h.updater.getStatus().phase).toBe('awaiting_confirmation')

    // 5. Restoring permission lets DEVICE_A confirm "now" and triggers #2802 captureUpdateResume.
    deviceAAllowed = true
    const confirmed = await h.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId,
      action: 'now',
    })
    expect('result' in confirmed).toBe(true)
    await flushMicrotasks()

    expect(h.captureUpdateResume).toHaveBeenCalledTimes(1)
    expect(h.flushRemoteEvents).toHaveBeenCalledTimes(1)
    expect(h.shutDown).toHaveBeenCalledTimes(1)
    expect(mockState.autoUpdater!.quitAndInstall).toHaveBeenCalledWith(true, true)
    expect(h.order).toEqual([
      'captureUpdateResume',
      'flushRemoteEvents',
      'onExitCommitted',
      'shutDown',
      'onCleanExit',
      'installUpdate',
    ])
    expect(h.updateEvents().some((s) => s.phase === 'restarting')).toBe(true)

    // 6. Re-submitting the already-resolved requestId fails cleanly with conflict.
    const replay = await h.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId,
      action: 'now',
    })
    expect(replay).toEqual({
      error: {
        code: 'conflict',
        message: expect.any(String),
      },
    })
  })

  it('cancels pending remote confirmation and dismisses the desktop dialog when the initiating device is removed', async () => {
    const win = makeFakeWindow()
    mockState.currentWindow = win
    const h = createHarness({ sessions: [BUSY_SESSION] })
    await makeUpdateReady(h.updater)

    await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
    await flushMicrotasks()
    expect(h.updater.getStatus().phase).toBe('awaiting_confirmation')
    expect(mockState.sendEvent).toHaveBeenCalledWith(
      win.webContents,
      'app:confirm-quit',
      expect.objectContaining({ reason: 'update' }),
    )
    const promptId = (mockState.sendEvent.mock.calls[0]![2] as { id: number }).id

    // Host removes DEVICE_A -> pending confirmation is cancelled and desktop prompt dismissed.
    h.setRemoteStatus(makeRemoteStatus([{ id: DEVICE_B, name: 'iPhone B' }]))
    await flushMicrotasks()

    expect(mockState.sendEvent).toHaveBeenCalledWith(
      win.webContents,
      'app:confirm-quit-resolved',
      promptId,
    )
    const status = h.updater.getStatus()
    expect(status.phase).toBe('cancelled')
    expect(status.confirmation).toBeNull()
    expect(status.outcome).toMatchObject({
      kind: 'cancelled',
      code: 'permission_revoked',
      by: 'host',
    })

    // Removed device attempting to confirm gets forbidden.
    const denied = await h.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId: 'anything',
      action: 'now',
    })
    expect(denied).toEqual({
      error: {
        code: 'forbidden',
        message: expect.any(String),
      },
    })
  })

  it('synchronizes resolution when the desktop user answers while a remote confirmation is pending, and vice versa', async () => {
    const win = makeFakeWindow()
    mockState.currentWindow = win
    const h = createHarness({ sessions: [BUSY_SESSION] })
    await makeUpdateReady(h.updater)

    // Case 1: Desktop user cancels a remotely initiated confirmation.
    await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
    await flushMicrotasks()
    const prompt1 = mockState.sendEvent.mock.calls[0]![2] as { id: number }
    const req1 = h.updater.getStatus().confirmation!.requestId

    h.quit.respond(prompt1.id, false)
    await flushMicrotasks()

    const afterDesktopCancel = h.updater.getStatus()
    expect(afterDesktopCancel.phase).toBe('cancelled')
    expect(afterDesktopCancel.confirmation).toBeNull()
    expect(afterDesktopCancel.outcome).toMatchObject({
      kind: 'cancelled',
      code: 'user_cancelled',
      by: 'local',
      requestId: req1,
    })

    // Case 2: Remote user cancels, which dismisses the open desktop confirmation dialog.
    mockState.sendEvent.mockClear()
    await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
    await flushMicrotasks()
    const prompt2 = mockState.sendEvent.mock.calls[0]![2] as { id: number }
    const req2 = h.updater.getStatus().confirmation!.requestId

    const cancelResp = await h.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId: req2,
      action: 'cancel',
    })
    expect('result' in cancelResp).toBe(true)
    await flushMicrotasks()

    expect(mockState.sendEvent).toHaveBeenCalledWith(
      win.webContents,
      'app:confirm-quit-resolved',
      prompt2.id,
    )
    expect(h.updater.getStatus().phase).toBe('cancelled')
    expect(h.updater.getStatus().outcome).toMatchObject({
      kind: 'cancelled',
      code: 'user_cancelled',
      by: 'remote',
      requestId: req2,
    })
  })

  it('forbids remote devices from confirming a locally initiated desktop update', async () => {
    const win = makeFakeWindow()
    mockState.currentWindow = win
    const h = createHarness({ sessions: [BUSY_SESSION] })
    await makeUpdateReady(h.updater)

    h.updater.restart()
    await flushMicrotasks()

    const pending = h.updater.getStatus()
    expect(pending.phase).toBe('awaiting_confirmation')
    expect(pending.confirmation!.initiator).toEqual({
      kind: 'local',
      deviceId: null,
      deviceName: null,
    })

    const attempt = await h.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId: pending.confirmation!.requestId,
      action: 'now',
    })
    expect(attempt).toEqual({
      error: {
        code: 'forbidden',
        message: expect.any(String),
      },
    })
  })

  it('supports whenIdle for busy terminals and sessions, restarts when both go idle, and allows cancelling while waiting', async () => {
    vi.useFakeTimers()
    try {
      const h = createHarness({ sessions: [], terminals: [BUSY_TERMINAL] })
      await makeUpdateReady(h.updater)

      await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
      await flushMicrotasks()

      const pending = h.updater.getStatus()
      expect(pending.phase).toBe('awaiting_confirmation')
      expect(pending.confirmation!.busy).toEqual({
        sessions: 0,
        waitableSessions: 0,
        terminals: 1,
        terminalDetails: [{ projectPath: '/work/app', title: 'pnpm test' }],
        unsavedFiles: 0,
      })
      expect(pending.confirmation!.choices).toEqual(['now', 'whenIdle', 'cancel'])

      // Choose whenIdle from initiating device.
      const waitResp = await h.admin.answer(DEVICE_A, 'updates.confirm', {
        requestId: pending.confirmation!.requestId,
        action: 'whenIdle',
      })
      expect('result' in waitResp).toBe(true)
      await flushMicrotasks()

      expect(h.updater.getStatus().phase).toBe('waiting_for_idle')
      expect(h.updater.getStatus().restartWhenIdle).toEqual({ sessions: 0, terminals: 1 })

      // Another device cannot cancel DEVICE_A's wait.
      const wrongCancel = await h.admin.answer(DEVICE_B, 'updates.cancel', undefined)
      expect(wrongCancel).toEqual({
        error: { code: 'forbidden', message: expect.any(String) },
      })

      // DEVICE_A can cancel while waiting for idle.
      const cancelled = await h.admin.answer(DEVICE_A, 'updates.cancel', undefined)
      expect('result' in cancelled).toBe(true)
      expect(h.updater.getStatus().phase).toBe('cancelled')
      expect(h.updater.getStatus().restartWhenIdle).toBeNull()
      expect(h.updater.getStatus().state.kind).toBe('ready')

      // Restart again and let the busy terminal finish naturally.
      await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
      await flushMicrotasks()
      const req2 = h.updater.getStatus().confirmation!.requestId
      await h.admin.answer(DEVICE_A, 'updates.confirm', { requestId: req2, action: 'whenIdle' })
      await flushMicrotasks()

      // Still busy after one poll -> does not restart.
      await vi.advanceTimersByTimeAsync(3_100)
      expect(h.shutDown).not.toHaveBeenCalled()

      // Terminal finishes -> restarts after two consecutive idle polls, without update-resume.
      h.setBusyTerminals([])
      await vi.advanceTimersByTimeAsync(6_500)
      await flushMicrotasks()

      expect(h.captureUpdateResume).not.toHaveBeenCalled()
      expect(h.shutDown).toHaveBeenCalledTimes(1)
      expect(mockState.autoUpdater!.quitAndInstall).toHaveBeenCalledWith(true, true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('offers only now and cancel when the app has to move, also after a refresh', async () => {
    const h = createHarness({
      sessions: [BUSY_SESSION],
      checkBundleWritable: async () => {
        throw Object.assign(new Error('read-only file system'), { code: 'EROFS' })
      },
    })
    await vi.waitFor(() => expect(h.updater.getStatus().readOnly).toBe(true))
    await h.updater.check()
    mockState.autoUpdater!.emit('update-available', { version: '0.1.29', files: [] })

    await h.admin.answer(DEVICE_A, 'updates.download', undefined)
    await vi.waitFor(() => expect(h.updater.getStatus().phase).toBe('awaiting_confirmation'))
    const { requestId, choices } = h.updater.getStatus().confirmation!
    expect(choices).toEqual(['now', 'cancel'])

    h.setBusyTerminals([BUSY_TERMINAL])
    await h.updater.refreshConfirmation()
    expect(h.updater.getStatus().confirmation).toMatchObject({
      requestId,
      busy: { sessions: 1, terminals: 1 },
      choices: ['now', 'cancel'],
    })
    for (const { confirmation } of h.updateEvents()) {
      expect(confirmation?.choices ?? []).not.toContain('whenIdle')
    }

    const cancelled = await h.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId,
      action: 'cancel',
    })
    expect('result' in cancelled).toBe(true)
    expect(h.updater.getStatus().phase).toBe('cancelled')
  })

  it('rejects whenIdle when unsaved desktop files exist and only exposes now/cancel choices', async () => {
    const win = makeFakeWindow()
    mockState.currentWindow = win
    const h = createHarness({ sessions: [BUSY_SESSION] })
    h.quit.setUnsaved(win.webContents as never, [{ projectPath: '/work', path: '/work/a.ts' }])
    await makeUpdateReady(h.updater)

    await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
    await flushMicrotasks()

    const confirmation = h.updater.getStatus().confirmation!
    expect(confirmation.busy.unsavedFiles).toBe(1)
    expect(confirmation.choices).toEqual(['now', 'cancel'])

    const rejected = await h.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId: confirmation.requestId,
      action: 'whenIdle',
    })
    expect(rejected).toEqual({
      error: {
        code: 'invalid_params',
        message: expect.any(String),
      },
    })
  })

  it('reports Windows host system confirmation before UAC and syncs cancellation without shutting down the host', async () => {
    let finishUac!: (result: WindowsInstallResult) => void
    const runWindowsInstaller = vi.fn(async (opts: WindowsInstallOptions) => {
      await opts.onAwaitingHostConfirmation?.()
      return new Promise<WindowsInstallResult>((resolve) => {
        finishUac = resolve
      })
    })
    const h = createHarness({
      platform: 'win32',
      confirmQuitWhileRunning: false,
      runWindowsInstaller,
    })
    await makeUpdateReady(h.updater)
    mockState.autoUpdater!.installerPath =
      'C:\\Users\\me\\AppData\\Local\\kettu-updater\\pending\\Kettu-0.1.29-x64-setup.exe'
    mockState.autoUpdater!.downloadedUpdateHelper = {
      file: mockState.autoUpdater!.installerPath,
      downloadedFileInfo: { isAdminRightsRequired: true },
    }

    await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
    await flushMicrotasks()

    // While waiting on Windows UAC, remote clients see awaiting_host_confirmation and host stays online.
    const awaiting = h.updater.getStatus()
    expect(awaiting.phase).toBe('awaiting_host_confirmation')
    expect(awaiting.hostConfirmation).toMatchObject({
      platform: 'win32',
      kind: 'windows_system',
      version: '0.1.29',
      initiator: { kind: 'remote', deviceId: DEVICE_A, deviceName: 'iPhone A' },
    })
    expect(h.flushRemoteEvents).toHaveBeenCalledTimes(1)
    expect(h.shutDown).not.toHaveBeenCalled()

    // User clicks "No" on Windows UAC -> cancelled outcome synced while host stays running.
    finishUac({
      kind: 'cancelled',
      code: 'host_confirmation_cancelled',
      exitCode: 1223,
      message: 'Windows system confirmation was cancelled on the host',
    })
    await flushMicrotasks()

    const cancelled = h.updater.getStatus()
    expect(cancelled.phase).toBe('cancelled')
    expect(cancelled.hostConfirmation).toBeNull()
    expect(cancelled.outcome).toMatchObject({
      kind: 'cancelled',
      code: 'host_confirmation_cancelled',
      by: 'host',
    })
    expect(cancelled.state.kind).toBe('ready')
    expect(h.clearUpdateResume).toHaveBeenCalledTimes(1)
    expect(h.onExitCommitted).not.toHaveBeenCalled()
    expect(h.shutDown).not.toHaveBeenCalled()
    expect(mockState.quit).not.toHaveBeenCalled()
  })

  it('syncs Windows host system confirmation approval into restarting and exits cleanly without double-launching installer', async () => {
    const runWindowsInstaller = vi.fn(
      async (opts: WindowsInstallOptions): Promise<WindowsInstallResult> => {
        await opts.onAwaitingHostConfirmation?.()
        return { kind: 'launched', elevated: true }
      },
    )
    const h = createHarness({
      platform: 'win32',
      confirmQuitWhileRunning: false,
      runWindowsInstaller,
    })
    await makeUpdateReady(h.updater)
    mockState.autoUpdater!.installerPath = 'C:\\Temp\\Kettu-0.1.29-x64-setup.exe'
    mockState.autoUpdater!.downloadedUpdateHelper = {
      file: mockState.autoUpdater!.installerPath,
      downloadedFileInfo: { isAdminRightsRequired: true },
    }

    await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
    await flushMicrotasks()

    const phases = h.updateEvents().map((s) => s.phase)
    expect(phases).toContain('accepted')
    expect(phases).toContain('awaiting_host_confirmation')
    expect(phases).toContain('restarting')
    expect(mockState.autoUpdater!.autoInstallOnAppQuit).toBe(false)
    expect(h.onExitCommitted).toHaveBeenCalledTimes(1)
    expect(h.shutDown).toHaveBeenCalledTimes(1)
    expect(h.onCleanExit).toHaveBeenCalledTimes(1)
    expect(mockState.quit).toHaveBeenCalledTimes(1)
    // Clean exit must be committed right after the installer launches, before the final flushRemoteEvents and shutDown.
    expect(h.order.indexOf('onExitCommitted')).toBeLessThan(
      h.order.lastIndexOf('flushRemoteEvents'),
    )
    expect(h.order.indexOf('onExitCommitted')).toBeLessThan(h.order.indexOf('shutDown'))
    // Because Windows installer was already launched via elevation, quitAndInstall must not run a second time.
    expect(mockState.autoUpdater!.quitAndInstall).not.toHaveBeenCalled()
  })

  it('syncs Windows host system confirmation failure without shutting down the host', async () => {
    const runWindowsInstaller = vi.fn(
      async (opts: WindowsInstallOptions): Promise<WindowsInstallResult> => {
        await opts.onAwaitingHostConfirmation?.()
        return {
          kind: 'failed',
          code: 'host_confirmation_failed',
          exitCode: 5,
          message: 'Windows installer elevation exited with code 5',
        }
      },
    )
    const h = createHarness({
      platform: 'win32',
      confirmQuitWhileRunning: false,
      runWindowsInstaller,
    })
    await makeUpdateReady(h.updater)
    mockState.autoUpdater!.installerPath = 'C:\\Temp\\Kettu-0.1.29-x64-setup.exe'

    await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
    await flushMicrotasks()

    const failed = h.updater.getStatus()
    expect(failed.phase).toBe('failed')
    expect(failed.hostConfirmation).toBeNull()
    expect(failed.outcome).toMatchObject({
      kind: 'failed',
      code: 'host_confirmation_failed',
      message: 'Windows installer elevation exited with code 5',
      by: 'host',
    })
    expect(h.clearUpdateResume).toHaveBeenCalledTimes(1)
    expect(h.onExitCommitted).not.toHaveBeenCalled()
    expect(h.shutDown).not.toHaveBeenCalled()
    expect(mockState.quit).not.toHaveBeenCalled()
  })

  it('aborts remote Windows update with localized process details when an external process locks Kettu.exe', async () => {
    const runWindowsInstaller = vi.fn()
    const checkWindowsLockedFiles = vi.fn(async (): Promise<WindowsLockedFilesCheckResult> => ({
      checkedFiles: ['C:\\Program Files\\Kettu\\Kettu.exe'],
      locks: [
        {
          file: 'C:\\Program Files\\Kettu\\Kettu.exe',
          pid: 27028,
          processName: 'DeltaForceClient-Win64-Shipping.exe',
          appName: 'DeltaForce',
          serviceName: null,
          executablePath: 'D:\\Games\\DeltaForceClient-Win64-Shipping.exe',
        },
      ],
    }))
    const h = createHarness({
      platform: 'win32',
      confirmQuitWhileRunning: false,
      runWindowsInstaller,
      checkWindowsLockedFiles,
    })
    await makeUpdateReady(h.updater)
    mockState.autoUpdater!.installerPath = 'C:\\Temp\\Kettu-0.1.29-x64-setup.exe'
    mockState.autoUpdater!.installDirectory = 'C:\\Program Files\\Kettu'

    await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
    await flushMicrotasks()

    const failed = h.updater.getStatus()
    expect(failed.phase).toBe('failed')
    expect(failed.state.kind).toBe('ready')
    expect(failed.outcome).toMatchObject({
      kind: 'failed',
      code: 'install_failed',
      by: 'host',
    })
    expect(failed.outcome?.message).toContain('Kettu.exe')
    expect(failed.outcome?.message).toContain('DeltaForceClient-Win64-Shipping.exe')
    expect(failed.outcome?.message).toContain('PID 27028')
    // Remote-initiated restarts must never block on a local modal dialog on the host.
    expect(mockState.showMessageBox).not.toHaveBeenCalled()
    expect(runWindowsInstaller).not.toHaveBeenCalled()
    expect(h.onExitCommitted).not.toHaveBeenCalled()
    expect(h.shutDown).not.toHaveBeenCalled()
    expect(mockState.quit).not.toHaveBeenCalled()
  })

  it('prompts local Windows users with locked file details and proceeds after Retry once the lock clears', async () => {
    let attempts = 0
    const checkWindowsLockedFiles = vi.fn(async (): Promise<WindowsLockedFilesCheckResult> => {
      attempts += 1
      if (attempts === 1) {
        return {
          checkedFiles: ['C:\\Program Files\\Kettu\\Kettu.exe'],
          locks: [
            {
              file: 'C:\\Program Files\\Kettu\\Kettu.exe',
              pid: 27028,
              processName: 'DeltaForceClient-Win64-Shipping.exe',
              appName: null,
              serviceName: null,
              executablePath: 'D:\\Games\\DeltaForceClient-Win64-Shipping.exe',
            },
          ],
        }
      }
      return { checkedFiles: ['C:\\Program Files\\Kettu\\Kettu.exe'], locks: [] }
    })
    const runWindowsInstaller = vi.fn(async (): Promise<WindowsInstallResult> => ({
      kind: 'launched',
      elevated: false,
      pid: 8888,
    }))
    mockState.showMessageBox.mockResolvedValueOnce({ response: 0 })

    const h = createHarness({
      platform: 'win32',
      confirmQuitWhileRunning: false,
      runWindowsInstaller,
      checkWindowsLockedFiles,
    })
    await makeUpdateReady(h.updater)
    mockState.autoUpdater!.installerPath = 'C:\\Temp\\Kettu-0.1.29-x64-setup.exe'
    mockState.autoUpdater!.installDirectory = 'C:\\Program Files\\Kettu'

    h.updater.restart()
    await flushMicrotasks()

    expect(checkWindowsLockedFiles).toHaveBeenCalledTimes(2)
    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)
    const dialogOpts = mockState.showMessageBox.mock.calls[0]![0] as {
      message?: string
      detail?: string
    }
    expect(dialogOpts.message).toContain('Kettu.exe')
    expect(dialogOpts.message).toContain('DeltaForceClient-Win64-Shipping.exe (PID 27028)')
    expect(dialogOpts.detail).toContain('C:\\Program Files\\Kettu\\Kettu.exe')
    expect(runWindowsInstaller).toHaveBeenCalledTimes(1)
    expect(h.shutDown).toHaveBeenCalledTimes(1)
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('aborts local Windows update cleanly when user cancels the locked-file dialog and fails open on probe errors', async () => {
    const checkWindowsLockedFiles = vi
      .fn<(options: DetectWindowsLockedFilesOptions) => Promise<WindowsLockedFilesCheckResult>>()
      .mockResolvedValueOnce({
        checkedFiles: ['C:\\Program Files\\Kettu\\resources\\app.asar'],
        locks: [
          {
            file: 'C:\\Program Files\\Kettu\\resources\\app.asar',
            pid: 9012,
            processName: 'scanner.exe',
            appName: null,
            serviceName: null,
            executablePath: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        checkedFiles: ['C:\\Program Files\\Kettu\\resources\\app.asar'],
        locks: [],
        probeError: 'PowerShell restricted',
      })
    const runWindowsInstaller = vi.fn(async (): Promise<WindowsInstallResult> => ({
      kind: 'launched',
      elevated: false,
    }))
    mockState.showMessageBox.mockResolvedValueOnce({ response: 1 })

    const h = createHarness({
      platform: 'win32',
      confirmQuitWhileRunning: false,
      runWindowsInstaller,
      checkWindowsLockedFiles,
    })
    await makeUpdateReady(h.updater)
    mockState.autoUpdater!.installerPath = 'C:\\Temp\\Kettu-0.1.29-x64-setup.exe'
    mockState.autoUpdater!.installDirectory = 'C:\\Program Files\\Kettu'

    // 1. Cancel on locked-file dialog aborts cleanly without quitting.
    h.updater.restart()
    await flushMicrotasks()

    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)
    expect(runWindowsInstaller).not.toHaveBeenCalled()
    expect(h.updater.getStatus().phase).toBe('failed')
    expect(h.updater.getStatus().outcome?.message).toContain('resources\\app.asar')
    expect(h.updater.getStatus().outcome?.message).toContain('scanner.exe (PID 9012)')
    expect(mockState.quit).not.toHaveBeenCalled()

    // 2. Retry when the lock probe itself fails -> fail open and launch installer.
    h.updater.restart()
    await flushMicrotasks()

    expect(runWindowsInstaller).toHaveBeenCalledTimes(1)
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('synchronously reflects consumed confirmation on updates.confirm and updates.cancel without returning stale awaiting_confirmation (#4008)', async () => {
    vi.useFakeTimers()
    try {
      const h = createHarness({ sessions: [BUSY_SESSION], terminals: [] })
      await makeUpdateReady(h.updater)

      // 1. Confirming `whenIdle` synchronously returns `waiting_for_idle` with confirmation cleared,
      //    and rejects an immediate synchronous replay with `conflict`.
      await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
      await flushMicrotasks()
      const req1 = h.updater.getStatus().confirmation!.requestId

      const waitResp = await h.admin.answer(DEVICE_A, 'updates.confirm', {
        requestId: req1,
        action: 'whenIdle',
      })
      expect('result' in waitResp).toBe(true)
      const waitStatus = (waitResp as { result: UpdateStatus }).result
      expect(waitStatus.phase).toBe('waiting_for_idle')
      expect(waitStatus.confirmation).toBeNull()
      expect(waitStatus.restartWhenIdle).toEqual({ sessions: 1 })
      expect(h.updater.getStatus().confirmation).toBeNull()

      const immediateReplay = await h.admin.answer(DEVICE_A, 'updates.confirm', {
        requestId: req1,
        action: 'now',
      })
      expect(immediateReplay).toEqual({
        error: { code: 'conflict', message: expect.any(String) },
      })

      // QuitFlow's microtask handoff still starts idle polling and restarts once idle.
      await flushMicrotasks()
      expect(h.updater.getStatus().phase).toBe('waiting_for_idle')

      // Cancel while waiting, then verify `whenIdle` cancelled synchronously before QuitFlow resumes
      // does not re-enter waiting once QuitFlow's microtask runs.
      await h.admin.answer(DEVICE_A, 'updates.cancel', undefined)
      await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
      await flushMicrotasks()
      const req2 = h.updater.getStatus().confirmation!.requestId
      const syncWait = h.updater.confirm(req2, 'whenIdle', {
        kind: 'remote',
        deviceId: DEVICE_A,
        deviceName: 'iPhone A',
      })
      expect(syncWait.phase).toBe('waiting_for_idle')
      expect(syncWait.confirmation).toBeNull()
      const syncCancelWait = h.updater.cancel('remote')
      expect(syncCancelWait.phase).toBe('cancelled')
      expect(syncCancelWait.restartWhenIdle).toBeNull()
      await flushMicrotasks()
      expect(h.updater.getStatus().phase).toBe('cancelled')
      expect(h.updater.getStatus().restartWhenIdle).toBeNull()

      // 2. Confirming `cancel` synchronously returns `cancelled` with confirmation cleared.
      await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
      await flushMicrotasks()
      const req3 = h.updater.getStatus().confirmation!.requestId
      const cancelResp = await h.admin.answer(DEVICE_A, 'updates.confirm', {
        requestId: req3,
        action: 'cancel',
      })
      expect('result' in cancelResp).toBe(true)
      const cancelStatus = (cancelResp as { result: UpdateStatus }).result
      expect(cancelStatus.phase).toBe('cancelled')
      expect(cancelStatus.confirmation).toBeNull()
      expect(cancelStatus.outcome).toMatchObject({
        kind: 'cancelled',
        code: 'user_cancelled',
        requestId: req3,
        by: 'remote',
      })
      const cancelledEventsBeforeFlush = h
        .updateEvents()
        .filter((s) => s.phase === 'cancelled' && s.outcome?.requestId === req3).length
      await flushMicrotasks()
      const cancelledEventsAfterFlush = h
        .updateEvents()
        .filter((s) => s.phase === 'cancelled' && s.outcome?.requestId === req3).length
      expect(cancelledEventsAfterFlush).toBe(cancelledEventsBeforeFlush)

      // 3. `updates.cancel` during `awaiting_confirmation` also clears confirmation synchronously.
      await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
      await flushMicrotasks()
      const req4 = h.updater.getStatus().confirmation!.requestId
      const directCancelResp = await h.admin.answer(DEVICE_A, 'updates.cancel', undefined)
      expect('result' in directCancelResp).toBe(true)
      const directCancelStatus = (directCancelResp as { result: UpdateStatus }).result
      expect(directCancelStatus.phase).toBe('cancelled')
      expect(directCancelStatus.confirmation).toBeNull()
      expect(directCancelStatus.outcome?.requestId).toBe(req4)
      await flushMicrotasks()

      // 4. Confirming `now` synchronously returns `accepted` with confirmation cleared, then restarts.
      await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
      await flushMicrotasks()
      const req5 = h.updater.getStatus().confirmation!.requestId
      const nowResp = await h.admin.answer(DEVICE_A, 'updates.confirm', {
        requestId: req5,
        action: 'now',
      })
      expect('result' in nowResp).toBe(true)
      const nowStatus = (nowResp as { result: UpdateStatus }).result
      expect(nowStatus.phase).toBe('accepted')
      expect(nowStatus.confirmation).toBeNull()
      expect(h.updater.getStatus().confirmation).toBeNull()

      await flushMicrotasks()
      expect(h.shutDown).toHaveBeenCalledTimes(1)
      expect(mockState.autoUpdater!.quitAndInstall).toHaveBeenCalledWith(true, true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('hides visible windows as soon as quit is committed, before shutDown and clearUpdateResume finish (#4980)', async () => {
    const win = makeFakeWindow()
    mockState.currentWindow = win
    mockState.allWindows = [win]
    mockState.appWindows = [win]

    let resolveShutdown!: () => void
    let resolveClearResume!: () => void
    const events: string[] = []
    const quit = new QuitFlow({
      settings: () => makeSettings({ confirmQuitWhileRunning: false }),
      busySessions: async () => [],
      busyTerminals: async () => [],
      clearUpdateResume: () =>
        new Promise<void>((resolve) => {
          events.push('clearUpdateResume:start')
          resolveClearResume = () => {
            events.push('clearUpdateResume:done')
            resolve()
          }
        }),
      onExitCommitted: () => {
        events.push(`onExitCommitted:visible=${String(win.isVisible())}`)
      },
      shutDown: () =>
        new Promise<void>((resolve) => {
          events.push(`shutDown:start:visible=${String(win.isVisible())}`)
          resolveShutdown = () => {
            events.push('shutDown:done')
            resolve()
          }
        }),
      onCleanExit: () => {
        events.push('onCleanExit')
      },
      installUpdate: async () => {},
      moveApp: async () => false,
      restartWhenIdle: () => {},
    })

    expect(quit.request('quit')).toBe(true)
    // Window hides synchronously before any disk I/O or host teardown finishes.
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(win.isVisible()).toBe(false)
    expect(quit.quitting).toBe(true)
    expect(mockState.quit).not.toHaveBeenCalled()
    expect(events).toEqual([
      'onExitCommitted:visible=false',
      'clearUpdateResume:start',
      'shutDown:start:visible=false',
    ])

    // Both shutdown and update-resume cleanup must settle before onCleanExit and app.quit().
    resolveShutdown()
    await flushMicrotasks()
    expect(mockState.quit).not.toHaveBeenCalled()

    resolveClearResume()
    await flushMicrotasks()
    expect(events).toContain('onCleanExit')
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('keeps windows visible while confirm-quit is pending or cancelled, then hides immediately upon confirmation (#4980)', async () => {
    const win = makeFakeWindow()
    mockState.currentWindow = win
    mockState.allWindows = [win]
    mockState.appWindows = [win]

    let resolveShutdown!: () => void
    const quit = new QuitFlow({
      settings: () => makeSettings({ confirmQuitWhileRunning: true }),
      busySessions: async () => [BUSY_SESSION],
      busyTerminals: async () => [],
      clearUpdateResume: async () => {},
      shutDown: () =>
        new Promise<void>((resolve) => {
          resolveShutdown = resolve
        }),
      installUpdate: async () => {},
      moveApp: async () => false,
      restartWhenIdle: () => {},
    })

    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()
    const firstPrompt = mockState.sendEvent.mock.calls.find(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number } | undefined
    expect(firstPrompt).toBeDefined()
    expect(win.hide).not.toHaveBeenCalled()
    expect(quit.quitting).toBe(false)

    // Cancelling the dialog leaves the window visible and idle.
    quit.respond(firstPrompt!.id, false)
    await flushMicrotasks()
    expect(win.hide).not.toHaveBeenCalled()
    expect(quit.quitting).toBe(false)

    // Requesting quit again and confirming hides the window right away before shutDown resolves.
    mockState.sendEvent.mockClear()
    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()
    const secondPrompt = mockState.sendEvent.mock.calls.find(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number } | undefined
    expect(secondPrompt).toBeDefined()

    quit.respond(secondPrompt!.id, true)
    await flushMicrotasks()
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(quit.quitting).toBe(true)
    expect(mockState.quit).not.toHaveBeenCalled()

    resolveShutdown()
    await flushMicrotasks()
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('triggers QuitFlow on Windows/Linux close of the last app window even when auxiliary panel windows exist (#4980)', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      const mainWin = makeFakeWindow()
      const panelWin = makeFakeWindow()
      mockState.currentWindow = mainWin
      mockState.allWindows = [mainWin, panelWin]
      mockState.appWindows = [mainWin]

      let resolveShutdown!: () => void
      const quit = new QuitFlow({
        settings: () => makeSettings({ confirmQuitWhileRunning: false, background: false }),
        busySessions: async () => [],
        busyTerminals: async () => [],
        clearUpdateResume: async () => {},
        shutDown: () =>
          new Promise<void>((resolve) => {
            resolveShutdown = resolve
          }),
        installUpdate: async () => {},
        moveApp: async () => false,
        restartWhenIdle: () => {},
      })

      quit.watchWindow(mainWin as never)
      const closeEvent = { preventDefault: vi.fn() }
      mainWin.emit('close', closeEvent)

      expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1)
      expect(mainWin.hide).toHaveBeenCalledTimes(1)
      expect(panelWin.hide).toHaveBeenCalledTimes(1)
      expect(quit.quitting).toBe(true)
      expect(mockState.quit).not.toHaveBeenCalled()

      resolveShutdown()
      await flushMicrotasks()
      expect(mockState.quit).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  it('hides via app.hide() on macOS when quitting from a native fullscreen window (#4980)', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    try {
      const win = makeFakeWindow({ fullScreen: true })
      mockState.currentWindow = win
      mockState.allWindows = [win]
      mockState.appWindows = [win]

      const quit = new QuitFlow({
        settings: () => makeSettings({ confirmQuitWhileRunning: false }),
        busySessions: async () => [],
        busyTerminals: async () => [],
        clearUpdateResume: async () => {},
        shutDown: async () => {},
        installUpdate: async () => {},
        moveApp: async () => false,
        restartWhenIdle: () => {},
      })

      expect(quit.request('quit')).toBe(true)
      expect(mockState.hide).toHaveBeenCalledTimes(1)
      expect(win.hide).not.toHaveBeenCalled()
      await flushMicrotasks()
      expect(mockState.quit).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  it('distinguishes confirmed idle, confirmed busy, and timeout/unavailable in queryUtilityHostBusy (#5951)', async () => {
    vi.useFakeTimers()
    try {
      const pending = new Map<
        number,
        (
          result:
            { ok: true; items: BusySession[] } | { ok: false; reason: 'timeout' | 'unavailable' },
        ) => void
      >()
      let nextId = 1

      // Non-running host states have no live process and confirm empty.
      for (const state of ['idle', 'stopped', 'failed'] as const) {
        const res = await queryUtilityHostBusy<BusySession>({
          state,
          timeoutMs: 2_000,
          nextRequestId: () => nextId++,
          pending,
          post: () => true,
        })
        expect(res).toEqual({ ok: true, items: [] })
      }

      // Transitioning host states are unknown/unavailable.
      for (const state of ['starting', 'waiting', 'stopping'] as const) {
        const res = await queryUtilityHostBusy<BusySession>({
          state,
          timeoutMs: 2_000,
          nextRequestId: () => nextId++,
          pending,
          post: () => true,
        })
        expect(res).toEqual({ ok: false, reason: 'unavailable' })
      }

      // Ready host with timely busy reply returns confirmed items.
      const busyRes = await queryUtilityHostBusy<BusySession>({
        state: 'ready',
        timeoutMs: 2_000,
        nextRequestId: () => nextId++,
        pending,
        post: (requestId) => {
          queueMicrotask(() => {
            pending.get(requestId)?.({ ok: true, items: [BUSY_SESSION] })
            pending.delete(requestId)
          })
          return true
        },
      })
      expect(busyRes).toEqual({ ok: true, items: [BUSY_SESSION] })

      // Ready host that fails to post returns unavailable.
      const postFailRes = await queryUtilityHostBusy<BusySession>({
        state: 'ready',
        timeoutMs: 2_000,
        nextRequestId: () => nextId++,
        pending,
        post: () => false,
      })
      expect(postFailRes).toEqual({ ok: false, reason: 'unavailable' })

      // Ready host that never answers times out with ok: false instead of empty [].
      const timeoutPromise = queryUtilityHostBusy<BusySession>({
        state: 'ready',
        timeoutMs: 2_000,
        nextRequestId: () => nextId++,
        pending,
        post: () => true,
      })
      await vi.advanceTimersByTimeAsync(2_050)
      expect(await timeoutPromise).toEqual({ ok: false, reason: 'timeout' })
      expect(pending.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('never restarts during wait-until-idle when busy queries time out, and requires consecutive confirmed idle polls (#5951)', async () => {
    vi.useFakeTimers()
    try {
      const pending = new Map<
        number,
        (
          result:
            { ok: true; items: BusySession[] } | { ok: false; reason: 'timeout' | 'unavailable' },
        ) => void
      >()
      let nextId = 1
      let sessionMode: 'busy' | 'timeout' | 'idle' = 'busy'
      let terminalCount: number | null = 0
      let pollCount = 0

      const h = createHarness({
        sessions: [BUSY_SESSION],
        waitableSessions: async () => {
          pollCount += 1
          const res = await queryUtilityHostBusy<BusySession>({
            state: 'ready',
            timeoutMs: 2_000,
            nextRequestId: () => nextId++,
            pending,
            post: (requestId) => {
              if (sessionMode === 'timeout') return true
              const items = sessionMode === 'busy' ? [BUSY_SESSION] : []
              queueMicrotask(() => {
                pending.get(requestId)?.({ ok: true, items })
                pending.delete(requestId)
              })
              return true
            },
          })
          return res.ok ? res.items.filter((s) => s.turnStartedAt !== null).length : null
        },
        busyTerminals: async () => terminalCount,
      })
      await makeUpdateReady(h.updater)

      // Enter wait-until-idle via normal confirmation flow while session is running.
      await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
      await flushMicrotasks()
      const requestId = h.updater.getStatus().confirmation!.requestId
      await h.admin.answer(DEVICE_A, 'updates.confirm', { requestId, action: 'whenIdle' })
      await flushMicrotasks()
      expect(h.updater.getStatus().phase).toBe('waiting_for_idle')
      expect(h.updater.getStatus().restartWhenIdle).toEqual({ sessions: 1 })

      // 1. Normal busy response blocks restart.
      await vi.advanceTimersByTimeAsync(3_100)
      expect(pollCount).toBeGreaterThanOrEqual(2)
      expect(h.shutDown).not.toHaveBeenCalled()
      expect(mockState.autoUpdater!.quitAndInstall).not.toHaveBeenCalled()

      // 2. Three consecutive busy-query timeouts (2000ms timeout + 3000ms poll interval each)
      // must be treated as unknown, preserve known busy count, and never trigger restart.
      sessionMode = 'timeout'
      const pollsBeforeTimeouts = pollCount
      await vi.advanceTimersByTimeAsync(16_000)
      expect(pollCount).toBeGreaterThanOrEqual(pollsBeforeTimeouts + 2)
      expect(h.shutDown).not.toHaveBeenCalled()
      expect(mockState.autoUpdater!.quitAndInstall).not.toHaveBeenCalled()
      expect(h.updater.getStatus().phase).toBe('waiting_for_idle')
      expect(h.updater.getStatus().restartWhenIdle).toEqual({ sessions: 1 })

      // 3. One confirmed idle poll followed by a terminal timeout resets consecutive idle count.
      sessionMode = 'idle'
      await vi.advanceTimersByTimeAsync(3_100)
      expect(h.shutDown).not.toHaveBeenCalled()

      terminalCount = null
      await vi.advanceTimersByTimeAsync(3_100)
      expect(h.shutDown).not.toHaveBeenCalled()

      // 4. First confirmed idle poll after timeout is still only 1/2 consecutive idle polls.
      terminalCount = 0
      await vi.advanceTimersByTimeAsync(3_100)
      expect(h.shutDown).not.toHaveBeenCalled()

      // 5. Second consecutive confirmed idle poll commits restart cleanly.
      await vi.advanceTimersByTimeAsync(3_100)
      await flushMicrotasks()
      expect(h.shutDown).toHaveBeenCalledTimes(1)
      expect(mockState.autoUpdater!.quitAndInstall).toHaveBeenCalledWith(true, true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('writes update-handoff.json on Windows installer launch and pending autoInstallOnAppQuit, but not on UAC cancel (#6239)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-remote-update-handoff-'))
    const fixedNow = 1_800_000_000_000
    try {
      // 1. UAC cancellation must NOT write a handoff marker.
      const cancelledH = createHarness({
        platform: 'win32',
        confirmQuitWhileRunning: false,
        userDataDir: dir,
        now: () => fixedNow,
        runWindowsInstaller: async () => ({
          kind: 'cancelled',
          code: 'host_confirmation_cancelled',
          exitCode: 1223,
          message: 'cancelled',
        }),
      })
      await makeUpdateReady(cancelledH.updater)
      mockState.autoUpdater!.installerPath =
        'C:\\Users\\me\\AppData\\Local\\kettu-updater\\pending\\Kettu-0.1.29-x64-setup.exe'
      await cancelledH.admin.answer(DEVICE_A, 'updates.restart', undefined)
      await flushMicrotasks()
      expect(await readUpdateHandoff(dir)).toBeNull()

      // 2. Successful direct Windows installer launch records PID, installerName, and target version.
      const launchedH = createHarness({
        platform: 'win32',
        confirmQuitWhileRunning: false,
        userDataDir: dir,
        now: () => fixedNow,
        runWindowsInstaller: async () => ({ kind: 'launched', elevated: false, pid: 4242 }),
      })
      await makeUpdateReady(launchedH.updater)
      mockState.autoUpdater!.installerPath =
        'C:\\Users\\me\\AppData\\Local\\kettu-updater\\pending\\Kettu-0.1.29-x64-setup.exe'
      await launchedH.admin.answer(DEVICE_A, 'updates.restart', undefined)
      await flushMicrotasks()

      expect(await readUpdateHandoff(dir)).toEqual({
        fromVersion: '0.1.28',
        toVersion: '0.1.29',
        startedAt: fixedNow,
        installerPid: 4242,
        installerName: 'Kettu-0.1.29-x64-setup.exe',
        relaunchAfterInstall: true,
      })

      // 3. Normal quit with autoInstallOnAppQuit enabled records handoff without force-run.
      const quitDir = await mkdtemp(join(tmpdir(), 'kettu-quit-handoff-'))
      try {
        const quitH = createHarness({
          platform: 'win32',
          confirmQuitWhileRunning: false,
          userDataDir: quitDir,
          now: () => fixedNow + 1000,
        })
        await makeUpdateReady(quitH.updater)
        mockState.autoUpdater!.autoInstallOnAppQuit = true
        mockState.autoUpdater!.installerPath =
          'C:\\Users\\me\\AppData\\Local\\kettu-updater\\pending\\Kettu-0.1.29-x64-setup.exe'
        quitH.updater.recordPendingQuitInstall()
        expect(await readUpdateHandoff(quitDir)).toEqual({
          fromVersion: '0.1.28',
          toVersion: '0.1.29',
          startedAt: fixedNow + 1000,
          installerPid: null,
          installerName: 'Kettu-0.1.29-x64-setup.exe',
          relaunchAfterInstall: false,
        })
      } finally {
        await rm(quitDir, { recursive: true, force: true })
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('tracks status.channel, checks automatically on stable -> beta switch, and never downgrades on beta -> stable', async () => {
    let currentSettings = makeSettings()
    const updater = new Updater({
      appState: makeAppState(),
      settings: () => currentSettings,
      requestRestart: () => false,
      waitableSessions: async () => 0,
      requestMove: () => false,
    })

    expect(updater.getStatus().channel).toBe('stable')

    // Switching stable -> beta updates status.channel and triggers a check immediately.
    currentSettings = {
      ...currentSettings,
      updates: { ...currentSettings.updates, channel: 'beta' },
    }
    updater.settingsChanged(currentSettings, new Set(['updates']))
    await vi.waitFor(() => {
      expect(mockState.autoUpdater!.checkForUpdates).toHaveBeenCalledTimes(1)
    })

    expect(updater.getStatus().channel).toBe('beta')
    expect(mockState.autoUpdater).not.toBeNull()
    expect(mockState.autoUpdater!.allowDowngrade).toBe(false)

    // Switching beta -> stable updates status.channel without triggering a downgrade check.
    currentSettings = {
      ...currentSettings,
      updates: { ...currentSettings.updates, channel: 'stable' },
    }
    updater.settingsChanged(currentSettings, new Set(['updates']))
    await flushMicrotasks()

    expect(updater.getStatus().channel).toBe('stable')
    expect(mockState.autoUpdater!.allowDowngrade).toBe(false)
    expect(mockState.autoUpdater!.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('clears available beta update without auto-downloading it when switching beta -> stable (#6492)', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'kettu-updater-cache-'))
    const userDataDir = await mkdtemp(join(tmpdir(), 'kettu-updater-data-'))
    try {
      let currentSettings: SettingsFile = {
        ...makeSettings(),
        updates: { ...DEFAULT_SETTINGS.updates, channel: 'beta', automatic: 'notify' },
      }
      const updater = new Updater({
        appState: makeAppState(),
        settings: () => currentSettings,
        platform: 'win32',
        userDataDir,
        cacheDir,
        requestRestart: () => true,
        waitableSessions: async () => 0,
        requestMove: () => false,
      })

      mockState.autoUpdater!.checkForUpdates.mockImplementationOnce(async () => {
        mockState.autoUpdater!.emit('update-available', {
          version: '0.1.78',
          files: [],
          releaseNotes: null,
        })
        return { isUpdateAvailable: true, updateInfo: { version: '0.1.78', files: [] } }
      })
      await updater.check()
      expect(updater.getStatus().state).toEqual({
        kind: 'available',
        version: '0.1.78',
        mode: 'install',
      })

      mockState.autoUpdater!.checkForUpdates.mockImplementationOnce(async () => {
        mockState.autoUpdater!.emit('update-not-available', { version: '0.1.28' })
        return { isUpdateAvailable: false, updateInfo: { version: '0.1.28', files: [] } }
      })
      currentSettings = {
        ...currentSettings,
        updates: { ...currentSettings.updates, channel: 'stable', automatic: 'download' },
      }
      updater.settingsChanged(currentSettings, new Set(['updates']))

      expect(updater.getStatus().state.kind).toBe('idle')
      expect(mockState.autoUpdater!.downloadUpdate).not.toHaveBeenCalled()
      await vi.waitFor(() => {
        expect(mockState.autoUpdater!.checkForUpdates).toHaveBeenCalledTimes(2)
      })
      expect(updater.getStatus().state.kind).toBe('idle')
      expect(mockState.autoUpdater!.autoInstallOnAppQuit).toBe(false)
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
      await rm(userDataDir, { recursive: true, force: true })
    }
  })

  it('cancels an in-flight beta download and discards late update-downloaded events on beta -> stable (#6492)', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'kettu-updater-cache-'))
    const userDataDir = await mkdtemp(join(tmpdir(), 'kettu-updater-data-'))
    try {
      const restartSpy = vi.fn(() => true)
      let currentSettings: SettingsFile = {
        ...makeSettings(),
        updates: { ...DEFAULT_SETTINGS.updates, channel: 'beta', automatic: 'notify' },
      }
      const updater = new Updater({
        appState: makeAppState(),
        settings: () => currentSettings,
        platform: 'win32',
        userDataDir,
        cacheDir,
        requestRestart: restartSpy,
        waitableSessions: async () => 0,
        requestMove: () => false,
      })

      mockState.autoUpdater!.checkForUpdates.mockImplementationOnce(async () => {
        mockState.autoUpdater!.emit('update-available', {
          version: '0.1.78',
          files: [],
          releaseNotes: null,
        })
        return { isUpdateAvailable: true, updateInfo: { version: '0.1.78', files: [] } }
      })
      await updater.check()

      let observedCancelToken: FakeCancellationToken | undefined
      mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
        (token?: FakeCancellationToken) =>
          new Promise<string[]>((_resolve, reject) => {
            observedCancelToken = token
            token?.once('cancel', () => reject(new Error('cancelled')))
          }),
      )
      const dlPromise = updater.download()
      await vi.waitFor(() => {
        expect(updater.getStatus().state.kind).toBe('downloading')
        expect(observedCancelToken).toBeDefined()
      })

      mockState.autoUpdater!.checkForUpdates.mockImplementationOnce(async () => {
        mockState.autoUpdater!.emit('update-not-available', { version: '0.1.28' })
        return { isUpdateAvailable: false, updateInfo: { version: '0.1.28', files: [] } }
      })
      currentSettings = {
        ...currentSettings,
        updates: { ...currentSettings.updates, channel: 'stable', automatic: 'download' },
      }
      updater.settingsChanged(currentSettings, new Set(['updates']))

      expect(observedCancelToken!.cancelled).toBe(true)
      expect(updater.getStatus().state.kind).toBe('idle')
      // Even if a late update-downloaded event races in from the cancelled beta download, ignore it.
      mockState.autoUpdater!.emit('update-downloaded', { version: '0.1.78', releaseNotes: null })
      expect(updater.getStatus().state.kind).toBe('idle')
      expect(restartSpy).not.toHaveBeenCalled()
      expect(mockState.autoUpdater!.autoInstallOnAppQuit).toBe(false)
      await dlPromise
      await vi.waitFor(() => {
        expect(mockState.autoUpdater!.checkForUpdates).toHaveBeenCalledTimes(2)
      })
      expect(updater.getStatus().state.kind).toBe('idle')
      expect(mockState.autoUpdater!.autoInstallOnAppQuit).toBe(false)
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
      await rm(userDataDir, { recursive: true, force: true })
    }
  })

  it('clears staged beta ready package, disables autoInstallOnAppQuit, and exits ready on beta -> stable (#6492)', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'kettu-updater-cache-'))
    const userDataDir = await mkdtemp(join(tmpdir(), 'kettu-updater-data-'))
    try {
      const pendingDir = join(cacheDir, 'pending')
      await mkdir(pendingDir, { recursive: true })
      await writeFile(
        join(pendingDir, 'update-info.json'),
        '{"fileName":"Kettu-0.1.78-x64-setup.exe"}',
      )
      const packageFile = join(pendingDir, 'Kettu-0.1.78-x64-setup.exe')
      await writeFile(packageFile, 'beta')
      const clearHelper = vi.fn(async () => {})
      mockState.autoUpdater!.downloadedUpdateHelper = {
        file: packageFile,
        clear: clearHelper,
      }

      let currentSettings: SettingsFile = {
        ...makeSettings(),
        updates: { ...DEFAULT_SETTINGS.updates, channel: 'beta', automatic: 'download' },
      }
      const updater = new Updater({
        appState: makeAppState(),
        settings: () => currentSettings,
        platform: 'win32',
        userDataDir,
        cacheDir,
        requestRestart: () => true,
        waitableSessions: async () => 0,
        requestMove: () => false,
      })
      mockState.autoUpdater!.checkForUpdates.mockImplementationOnce(async () => {
        mockState.autoUpdater!.emit('update-available', {
          version: '0.1.78',
          files: [],
          releaseNotes: null,
        })
        return { isUpdateAvailable: true, updateInfo: { version: '0.1.78', files: [] } }
      })
      mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(async () => {
        mockState.autoUpdater!.emit('update-downloaded', {
          version: '0.1.78',
          releaseNotes: null,
        })
        return []
      })
      await updater.check()
      await vi.waitFor(() => {
        expect(updater.getStatus().state.kind).toBe('ready')
      })
      await flushMicrotasks()
      expect(mockState.autoUpdater!.autoInstallOnAppQuit).toBe(true)

      mockState.autoUpdater!.checkForUpdates.mockImplementationOnce(async () => {
        mockState.autoUpdater!.emit('update-not-available', { version: '0.1.28' })
        return { isUpdateAvailable: false, updateInfo: { version: '0.1.28', files: [] } }
      })
      currentSettings = {
        ...currentSettings,
        updates: { ...currentSettings.updates, channel: 'stable', automatic: 'download' },
      }
      updater.settingsChanged(currentSettings, new Set(['updates']))

      expect(updater.getStatus().state.kind).toBe('idle')
      expect(mockState.autoUpdater!.autoInstallOnAppQuit).toBe(false)
      await vi.waitFor(() => {
        expect(mockState.autoUpdater!.checkForUpdates).toHaveBeenCalledTimes(2)
      })
      // Clearing the helper would empty the folder, whoever's the files in it are.
      expect(clearHelper).not.toHaveBeenCalled()
      await expect(stat(pendingDir)).rejects.toThrow()
      expect(updater.getStatus().state.kind).toBe('idle')
      expect(mockState.autoUpdater!.autoInstallOnAppQuit).toBe(false)
      updater.recordPendingQuitInstall()
      expect(await readUpdateHandoff(userDataDir)).toBeNull()

      // Pure state transition check: channel-reset and not-available(clearReady: true) exit ready.
      const readyState = { kind: 'ready' as const, version: '0.1.78' }
      const ctx = {
        mode: 'install' as const,
        autoDownload: true,
        lastCheckedAt: null,
        lastAvailable: null,
      }
      expect(nextState(readyState, { type: 'not-available', at: 100 }, ctx)).toEqual(readyState)
      expect(
        nextState(readyState, { type: 'not-available', at: 100, clearReady: true }, ctx),
      ).toEqual({ kind: 'idle', checkedAt: 100 })
      expect(nextState(readyState, { type: 'channel-reset', checkedAt: null }, ctx)).toEqual({
        kind: 'idle',
        checkedAt: null,
      })
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
      await rm(userDataDir, { recursive: true, force: true })
    }
  })

  it('rolls back acceptedPhase on macOS readOnly beginDownload when requestMove returns false (#6474)', async () => {
    const requestMove = vi.fn<() => boolean | undefined>(() => false)
    const updater = new Updater({
      appState: makeAppState(),
      settings: () => makeSettings(),
      platform: 'darwin',
      checkBundleWritable: async () => {
        const err = Object.assign(new Error('read-only file system'), { code: 'EROFS' })
        throw err
      },
      requestRestart: () => false,
      waitableSessions: async () => 0,
      requestMove,
    })

    await vi.waitFor(() => {
      expect(updater.getStatus().readOnly).toBe(true)
    })

    mockState.autoUpdater!.checkForUpdates.mockImplementationOnce(async () => {
      mockState.autoUpdater!.emit('update-available', {
        version: '0.1.29',
        files: [],
        releaseNotes: null,
      })
      return { isUpdateAvailable: true, updateInfo: { version: '0.1.29', files: [] } }
    })
    await updater.check()
    expect(updater.getStatus().state.kind).toBe('available')

    // First attempt rejected by QuitFlow (another quit/move in progress): must not stick in accepted.
    await updater.download()
    expect(requestMove).toHaveBeenCalledTimes(1)
    expect(updater.getStatus().phase).toBe('failed')
    expect(updater.getStatus().outcome?.code).toBe('move_failed')
    expect(updater.getStatus().state.kind).toBe('available')

    // Subsequent attempt once QuitFlow is idle succeeds and enters accepted phase cleanly.
    requestMove.mockReturnValueOnce(true)
    await updater.download()
    expect(requestMove).toHaveBeenCalledTimes(2)
    expect(updater.getStatus().phase).toBe('accepted')
    expect(updater.getStatus().outcome).toBeNull()
  })

  it('escalates Cmd+Q / before-quit during renderer confirmClose instead of swallowing it (#6473)', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    try {
      const win = makeFakeWindow()
      mockState.currentWindow = win
      mockState.allWindows = [win]
      mockState.appWindows = [win]

      const shutDown = vi.fn(async () => {})
      const quit = new QuitFlow({
        settings: () => makeSettings({ confirmQuitWhileRunning: false }),
        busySessions: async () => [],
        busyTerminals: async () => [],
        clearUpdateResume: async () => {},
        shutDown,
        installUpdate: async () => {},
        moveApp: async () => false,
        restartWhenIdle: () => {},
      })

      quit.watchWindow(win as never)
      quit.setUnsaved(win.webContents as never, [{ projectPath: '/work', path: '/work/notes.md' }])

      // Closing the window with unsaved edits opens the renderer confirmClose dialog.
      const closeEvent = { preventDefault: vi.fn() }
      win.emit('close', closeEvent)
      expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1)
      await flushMicrotasks()

      const closePrompt = mockState.sendEvent.mock.calls.find(
        ([, channel]) => channel === 'app:confirm-quit',
      )?.[2] as { id: number; reason: string } | undefined
      expect(closePrompt?.reason).toBe('close')

      // Triggering Cmd+Q (before-quit) while confirmClose is open must dismiss the close prompt
      // and escalate straight to an app-wide quit prompt without closing the window prematurely.
      const beforeQuitEvent = { preventDefault: vi.fn() }
      mockState.appEmitter!.emit('before-quit', beforeQuitEvent)
      expect(beforeQuitEvent.preventDefault).toHaveBeenCalledTimes(1)
      await flushMicrotasks()

      expect(mockState.sendEvent).toHaveBeenCalledWith(
        win.webContents,
        'app:confirm-quit-resolved',
        closePrompt!.id,
      )
      expect(win.close).not.toHaveBeenCalled()

      const quitPrompt = mockState.sendEvent.mock.calls.findLast(
        ([, channel]) => channel === 'app:confirm-quit',
      )?.[2] as { id: number; reason: string; unsaved: { path: string }[] } | undefined
      expect(quitPrompt).toMatchObject({
        reason: 'quit',
        unsaved: [{ projectPath: '/work', path: '/work/notes.md' }],
      })

      quit.respond(quitPrompt!.id, true)
      await flushMicrotasks()
      expect(shutDown).toHaveBeenCalledTimes(1)
      expect(mockState.quit).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  it('queues tray quit during native confirmClose and runs quit once the native dialog settles (#6473)', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    try {
      const win = makeFakeWindow()
      mockState.currentWindow = win
      mockState.allWindows = [win]
      mockState.appWindows = [win]

      let resolveNativeClose!: (res: { response: number }) => void
      mockState.showMessageBox.mockImplementationOnce(
        () =>
          new Promise<{ response: number }>((resolve) => {
            resolveNativeClose = resolve
          }),
      )

      const shutDown = vi.fn(async () => {})
      const quit = new QuitFlow({
        settings: () => makeSettings({ confirmQuitWhileRunning: false }),
        busySessions: async () => [],
        busyTerminals: async () => [],
        clearUpdateResume: async () => {},
        shutDown,
        installUpdate: async () => {},
        moveApp: async () => false,
        restartWhenIdle: () => {},
      })

      quit.watchWindow(win as never)
      quit.setUnsaved(win.webContents as never, [{ projectPath: '/work', path: '/work/draft.md' }])

      const closeEvent = { preventDefault: vi.fn() }
      win.emit('close', closeEvent)
      await flushMicrotasks()

      const closePrompt = mockState.sendEvent.mock.calls.find(
        ([, channel]) => channel === 'app:confirm-quit',
      )?.[2] as { id: number } | undefined
      // Fall back to a native dialog (cannot be dismissed programmatically).
      quit.unhandled(closePrompt!.id, win.webContents as never)
      await flushMicrotasks()
      expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)

      // Tray quit arrives while the native close dialog is still open -> queued, not dropped.
      expect(quit.request('quit')).toBe(true)
      // Duplicate quit while already queued returns false.
      expect(quit.request('quit')).toBe(false)

      // User confirms closing the window without saving -> window closes and queued quit completes
      // without asking a second time about the already-closed window's unsaved edits.
      resolveNativeClose({ response: 1 })
      await flushMicrotasks()

      expect(win.close).toHaveBeenCalledTimes(1)
      expect(shutDown).toHaveBeenCalledTimes(1)
      expect(mockState.quit).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  it('still runs queued quit and preserves unsaved edits when native confirmClose is cancelled (#6473)', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    try {
      const win = makeFakeWindow()
      mockState.currentWindow = win
      mockState.allWindows = [win]
      mockState.appWindows = [win]

      let resolveNativeClose!: (res: { response: number }) => void
      mockState.showMessageBox.mockImplementationOnce(
        () =>
          new Promise<{ response: number }>((resolve) => {
            resolveNativeClose = resolve
          }),
      )

      const shutDown = vi.fn(async () => {})
      const quit = new QuitFlow({
        settings: () => makeSettings({ confirmQuitWhileRunning: false }),
        busySessions: async () => [],
        busyTerminals: async () => [],
        clearUpdateResume: async () => {},
        shutDown,
        installUpdate: async () => {},
        moveApp: async () => false,
        restartWhenIdle: () => {},
      })

      quit.watchWindow(win as never)
      quit.setUnsaved(win.webContents as never, [{ projectPath: '/work', path: '/work/keep.md' }])

      win.emit('close', { preventDefault: vi.fn() })
      await flushMicrotasks()
      const closePrompt = mockState.sendEvent.mock.calls.find(
        ([, channel]) => channel === 'app:confirm-quit',
      )?.[2] as { id: number } | undefined
      quit.unhandled(closePrompt!.id, win.webContents as never)
      await flushMicrotasks()

      expect(quit.request('quit')).toBe(true)

      // User cancels the single-window close dialog -> window stays open and queued quit still asks.
      resolveNativeClose({ response: 0 })
      await flushMicrotasks()

      expect(win.close).not.toHaveBeenCalled()
      const quitPrompt = mockState.sendEvent.mock.calls.findLast(
        ([, channel]) => channel === 'app:confirm-quit',
      )?.[2] as { id: number; reason: string; unsaved: { path: string }[] } | undefined
      expect(quitPrompt).toMatchObject({
        reason: 'quit',
        unsaved: [{ projectPath: '/work', path: '/work/keep.md' }],
      })

      quit.respond(quitPrompt!.id, true)
      await flushMicrotasks()
      expect(shutDown).toHaveBeenCalledTimes(1)
      expect(mockState.quit).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  it('prompts dirty unsaved guards on window close and app quit, targeting the dirty window (#6987)', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    try {
      const dirtyWin = makeFakeWindow({ id: 201 })
      const focusedWin = makeFakeWindow({ id: 202 })
      mockState.currentWindow = focusedWin
      mockState.allWindows = [dirtyWin, focusedWin]
      mockState.appWindows = [dirtyWin, focusedWin]

      const shutDown = vi.fn(async () => {})
      const quit = new QuitFlow({
        settings: () => makeSettings({ confirmQuitWhileRunning: false }),
        busySessions: async () => [],
        busyTerminals: async () => [],
        clearUpdateResume: async () => {},
        shutDown,
        installUpdate: async () => {},
        moveApp: async () => false,
        restartWhenIdle: () => {},
      })

      quit.watchWindow(dirtyWin as never)
      quit.watchWindow(focusedWin as never)
      quit.setUnsavedGuards(dirtyWin.webContents as never, ['Code Reviewer'])

      // 1. Closing the dirty window prompts for its unsaved guards and stays open on cancel.
      const closeEvent = { preventDefault: vi.fn() }
      dirtyWin.emit('close', closeEvent)
      expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1)
      await flushMicrotasks()

      const closePrompt = mockState.sendEvent.mock.calls.find(
        ([, channel]) => channel === 'app:confirm-quit',
      )
      expect(closePrompt?.[0]).toBe(dirtyWin.webContents)
      expect(closePrompt?.[2]).toMatchObject({
        reason: 'close',
        unsaved: [],
        unsavedGuards: ['Code Reviewer'],
      })

      quit.respond((closePrompt![2] as { id: number }).id, false)
      await flushMicrotasks()
      expect(dirtyWin.close).not.toHaveBeenCalled()

      // 2. App-wide quit targets dirtyWin even though focusedWin is currentWindow.
      mockState.sendEvent.mockClear()
      const beforeQuitEvent = { preventDefault: vi.fn() }
      mockState.appEmitter!.emit('before-quit', beforeQuitEvent)
      expect(beforeQuitEvent.preventDefault).toHaveBeenCalledTimes(1)
      await flushMicrotasks()

      const quitPrompt = mockState.sendEvent.mock.calls.find(
        ([, channel]) => channel === 'app:confirm-quit',
      )
      expect(quitPrompt?.[0]).toBe(dirtyWin.webContents)
      expect(quitPrompt?.[2]).toMatchObject({
        reason: 'quit',
        unsaved: [],
        unsavedGuards: ['Code Reviewer'],
        keepRunning: false,
        whenIdle: false,
      })
      expect(dirtyWin.focus).toHaveBeenCalled()

      // Confirming quits cleanly without a second dialog when no files or sessions are active.
      quit.respond((quitPrompt![2] as { id: number }).id, true)
      await flushMicrotasks()
      expect(shutDown).toHaveBeenCalledTimes(1)
      expect(mockState.quit).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  it('recomputes keepRunning after unsaved guards are saved vs discarded during quit with busy sessions (#6987)', async () => {
    const win = makeFakeWindow({ id: 211 })
    mockState.currentWindow = win
    mockState.allWindows = [win]
    mockState.appWindows = [win]

    const shutDown = vi.fn(async () => {})
    const quit = new QuitFlow({
      settings: () => makeSettings({ confirmQuitWhileRunning: true }),
      busySessions: async () => [BUSY_SESSION],
      busyTerminals: async () => [],
      clearUpdateResume: async () => {},
      shutDown,
      installUpdate: async () => {},
      moveApp: async () => false,
      restartWhenIdle: () => {},
    })

    quit.watchWindow(win as never)
    quit.setUnsavedGuards(win.webContents as never, ['Release notes'])

    // First attempt: user clicks Don't save (guards remain dirty), so keepRunning stays false.
    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    const guardPrompt1 = mockState.sendEvent.mock.calls.find(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number; unsavedGuards?: string[] }
    expect(guardPrompt1.unsavedGuards).toEqual(['Release notes'])
    quit.respond(guardPrompt1.id, true)
    await flushMicrotasks()

    const busyPrompt1 = mockState.sendEvent.mock.calls.findLast(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number; keepRunning: boolean; sessions: BusySession[] }
    expect(busyPrompt1.sessions).toHaveLength(1)
    expect(busyPrompt1.keepRunning).toBe(false)

    // Cancel at QuitConfirm -> quit aborts cleanly.
    quit.respond(busyPrompt1.id, false)
    await flushMicrotasks()
    expect(shutDown).not.toHaveBeenCalled()

    // Second attempt: user saves the guard (clearing unsavedGuards before responding), so keepRunning becomes true.
    mockState.sendEvent.mockClear()
    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    const guardPrompt2 = mockState.sendEvent.mock.calls.find(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number; unsavedGuards?: string[] }
    expect(guardPrompt2.unsavedGuards).toEqual(['Release notes'])
    quit.setUnsavedGuards(win.webContents as never, [])
    quit.respond(guardPrompt2.id, true)
    await flushMicrotasks()

    const busyPrompt2 = mockState.sendEvent.mock.calls.findLast(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number; keepRunning: boolean }
    expect(busyPrompt2.keepRunning).toBe(true)

    quit.respond(busyPrompt2.id, false)
    await flushMicrotasks()
  })

  it('includes dirty unsaved guards in remote update confirmation, rejects whenIdle, and dismisses on remote decision (#6987)', async () => {
    const win = makeFakeWindow({ id: 221 })
    mockState.currentWindow = win
    mockState.allWindows = [win]
    mockState.appWindows = [win]

    const h = createHarness({ sessions: [BUSY_SESSION] })
    h.quit.setUnsavedGuards(win.webContents as never, ['Code Reviewer'])
    await makeUpdateReady(h.updater)

    await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
    await flushMicrotasks()

    const confirmation = h.updater.getStatus().confirmation!
    expect(confirmation.busy.unsavedFiles).toBe(1)
    expect(confirmation.choices).toEqual(['now', 'cancel'])

    const guardPrompt = mockState.sendEvent.mock.calls.find(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number; unsavedGuards?: string[] } | undefined
    expect(guardPrompt?.unsavedGuards).toEqual(['Code Reviewer'])

    // Remote cancel dismisses the desktop guard prompt and cancels the update.
    await h.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId: confirmation.requestId,
      action: 'cancel',
    })
    await flushMicrotasks()

    expect(mockState.sendEvent).toHaveBeenCalledWith(
      win.webContents,
      'app:confirm-quit-resolved',
      guardPrompt!.id,
    )
    expect(h.updater.getStatus().phase).toBe('cancelled')
    expect(h.shutDown).not.toHaveBeenCalled()

    // Retry and let remote confirm 'now' -> dismisses desktop prompt and restarts immediately.
    mockState.sendEvent.mockClear()
    await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
    await flushMicrotasks()
    const confirmation2 = h.updater.getStatus().confirmation!
    const guardPrompt2 = mockState.sendEvent.mock.calls.find(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number } | undefined

    await h.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId: confirmation2.requestId,
      action: 'now',
    })
    await flushMicrotasks()

    expect(mockState.sendEvent).toHaveBeenCalledWith(
      win.webContents,
      'app:confirm-quit-resolved',
      guardPrompt2!.id,
    )
    expect(h.shutDown).toHaveBeenCalledTimes(1)
  })

  it('escalates confirmClose with unsaved guards on before-quit and falls back to native dialog when unhandled (#6987)', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    try {
      const win = makeFakeWindow({ id: 231 })
      mockState.currentWindow = win
      mockState.allWindows = [win]
      mockState.appWindows = [win]

      const shutDown = vi.fn(async () => {})
      const quit = new QuitFlow({
        settings: () => makeSettings({ confirmQuitWhileRunning: false }),
        busySessions: async () => [],
        busyTerminals: async () => [],
        clearUpdateResume: async () => {},
        shutDown,
        installUpdate: async () => {},
        moveApp: async () => false,
        restartWhenIdle: () => {},
      })

      quit.watchWindow(win as never)
      quit.setUnsavedGuards(win.webContents as never, ['Bot Memory'])

      win.emit('close', { preventDefault: vi.fn() })
      await flushMicrotasks()

      const closePrompt = mockState.sendEvent.mock.calls.find(
        ([, channel]) => channel === 'app:confirm-quit',
      )?.[2] as { id: number; reason: string; unsavedGuards?: string[] } | undefined
      expect(closePrompt).toMatchObject({ reason: 'close', unsavedGuards: ['Bot Memory'] })

      // Cmd+Q while close guard prompt is open dismisses close prompt and escalates to app-wide quit.
      mockState.appEmitter!.emit('before-quit', { preventDefault: vi.fn() })
      await flushMicrotasks()

      expect(mockState.sendEvent).toHaveBeenCalledWith(
        win.webContents,
        'app:confirm-quit-resolved',
        closePrompt!.id,
      )
      expect(win.close).not.toHaveBeenCalled()

      const quitPrompt = mockState.sendEvent.mock.calls.findLast(
        ([, channel]) => channel === 'app:confirm-quit',
      )?.[2] as { id: number; reason: string; unsavedGuards?: string[] } | undefined
      expect(quitPrompt).toMatchObject({ reason: 'quit', unsavedGuards: ['Bot Memory'] })

      // If renderer has no listener, native fallback lists the unsaved guard name.
      mockState.showMessageBox.mockResolvedValueOnce({ response: 0 })
      quit.unhandled(quitPrompt!.id, win.webContents as never)
      await flushMicrotasks()

      expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)
      const dialogOptions = mockState.showMessageBox.mock.calls[0]?.[1] as {
        detail?: string
        buttons?: string[]
      }
      expect(dialogOptions.detail).toContain('Bot Memory')
      expect(shutDown).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  it('propagates shutDown flush failures into quit error handling without re-hiding committed windows (#7525)', async () => {
    const win = makeFakeWindow({ id: 241 })
    mockState.currentWindow = win
    mockState.allWindows = [win]
    mockState.appWindows = [win]

    const onBeforeHideWindows = vi.fn()
    const onExitCommitted = vi.fn()
    const onCleanExit = vi.fn()
    const clearUpdateResume = vi.fn(async () => {})
    const relaunch = vi.fn(() => ({ args: ['--relaunch'] }))
    const shutDown = vi.fn(async () => {
      throw new AggregateError(
        [Object.assign(new Error('EACCES'), { code: 'EACCES' })],
        'Could not flush state before exit: settings',
      )
    })

    const quit = new QuitFlow({
      settings: () => makeSettings({ confirmQuitWhileRunning: false }),
      busySessions: async () => [],
      busyTerminals: async () => [],
      clearUpdateResume,
      onBeforeHideWindows,
      onExitCommitted,
      shutDown,
      onCleanExit,
      installUpdate: async () => {},
      moveApp: async () => false,
      restartWhenIdle: () => {},
    })

    expect(quit.restart(relaunch)).toBe(true)
    await vi.waitFor(() => expect(mockState.quit).toHaveBeenCalledTimes(1))

    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(onBeforeHideWindows).toHaveBeenCalledTimes(1)
    expect(onExitCommitted).toHaveBeenCalledTimes(1)
    expect(onCleanExit).toHaveBeenCalledTimes(1)
    expect(clearUpdateResume).toHaveBeenCalled()
    expect(mockState.relaunch).not.toHaveBeenCalled()
  })

  it('rolls back acceptedPhase and reports restart_failed when restartConfirmed() is rejected by an active quit dialog (#7607)', async () => {
    const win = makeFakeWindow({ id: 251 })
    mockState.currentWindow = win
    mockState.allWindows = [win]
    mockState.appWindows = [win]

    const h = createHarness({ sessions: [BUSY_SESSION] })
    await makeUpdateReady(h.updater)

    // Open a normal quit confirmation dialog so QuitFlow is busy (phase !== 'idle')
    // while Updater has no update confirmation of its own.
    expect(h.quit.request('quit')).toBe(true)
    await flushMicrotasks()
    const quitPrompt = mockState.sendEvent.mock.calls.find(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number; reason: string } | undefined
    expect(quitPrompt?.reason).toBe('quit')
    expect(h.updater.getStatus().confirmation).toBeNull()

    // Clicking "Restart now" in the update dialog calls restartConfirmed(); QuitFlow rejects it.
    // Updater must roll back acceptedPhase and report restart_failed rather than sticking in accepted.
    h.updater.restartConfirmed()
    const failed = h.updater.getStatus()
    expect(failed.state.kind).toBe('ready')
    expect(failed.phase).toBe('failed')
    expect(failed.outcome).toMatchObject({
      kind: 'failed',
      code: 'restart_failed',
      message: 'Another quit or restart is already in progress',
      requestId: failed.requestId,
      by: 'host',
    })
    expect(failed.initiator).toEqual({ kind: 'local', deviceId: null, deviceName: null })

    // Cancelling the normal quit dialog leaves QuitFlow idle without stalling the update state.
    h.quit.respond(quitPrompt!.id, false)
    await flushMicrotasks()
    expect(h.shutDown).not.toHaveBeenCalled()
    expect(h.updater.getStatus().phase).toBe('failed')
    expect(h.updater.getStatus().state.kind).toBe('ready')

    // Retrying restartConfirmed() once QuitFlow is idle succeeds cleanly.
    h.updater.restartConfirmed()
    await flushMicrotasks()
    expect(h.captureUpdateResume).toHaveBeenCalledTimes(1)
    expect(h.shutDown).toHaveBeenCalledTimes(1)
    expect(mockState.autoUpdater!.quitAndInstall).toHaveBeenCalledWith(true, true)
  })

  it('guards restartConfirmed() and restart() during active accepted and timing confirmation phases (#7607)', async () => {
    const h = createHarness({ sessions: [BUSY_SESSION] })
    await makeUpdateReady(h.updater)
    const requestSpy = vi.spyOn(h.quit, 'request')

    const remoteRestart = h.admin.answer(DEVICE_A, 'updates.restart', undefined)
    expect(h.updater.getStatus().phase).toBe('accepted')
    const acceptedRequestId = h.updater.getStatus().requestId
    expect(requestSpy).toHaveBeenCalledTimes(1)

    // Calling restartConfirmed() or restart() during acceptedPhase must be a no-op
    // and preserve the in-flight request without emitting a spurious restart_failed.
    h.updater.restartConfirmed()
    h.updater.restart()
    expect(requestSpy).toHaveBeenCalledTimes(1)
    expect(h.updater.getStatus().phase).toBe('accepted')
    expect(h.updater.getStatus().requestId).toBe(acceptedRequestId)
    expect(h.updater.getStatus().initiator).toEqual({
      kind: 'remote',
      deviceId: DEVICE_A,
      deviceName: 'iPhone A',
    })
    expect(h.updater.getStatus().outcome).toBeNull()

    await remoteRestart
    await flushMicrotasks()
    const awaiting = h.updater.getStatus()
    expect(awaiting.phase).toBe('awaiting_confirmation')
    expect(awaiting.confirmation?.requestId).toBe(acceptedRequestId)

    // Calling restartConfirmed() while timing confirmation is active must be a no-op.
    h.updater.restartConfirmed()
    expect(requestSpy).toHaveBeenCalledTimes(1)
    expect(h.updater.getStatus().phase).toBe('awaiting_confirmation')
    expect(h.updater.getStatus().confirmation?.requestId).toBe(acceptedRequestId)
    expect(h.updater.getStatus().initiator).toEqual({
      kind: 'remote',
      deviceId: DEVICE_A,
      deviceName: 'iPhone A',
    })
    expect(h.updater.getStatus().outcome).toBeNull()

    // Cancelling the pending remote confirmation still works cleanly afterward.
    await h.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId: acceptedRequestId!,
      action: 'cancel',
    })
    await flushMicrotasks()
    expect(h.updater.getStatus().phase).toBe('cancelled')
  })

  it('guards restartConfirmed() during active Windows hostConfirmation phase (#7607)', async () => {
    let finishUac!: (result: WindowsInstallResult) => void
    const h = createHarness({
      platform: 'win32',
      confirmQuitWhileRunning: false,
      runWindowsInstaller: vi.fn(async (opts: WindowsInstallOptions) => {
        await opts.onAwaitingHostConfirmation?.()
        return new Promise<WindowsInstallResult>((resolve) => {
          finishUac = resolve
        })
      }),
    })
    await makeUpdateReady(h.updater)
    mockState.autoUpdater!.installerPath = 'C:\\Temp\\Kettu-0.1.29-x64-setup.exe'
    mockState.autoUpdater!.downloadedUpdateHelper = {
      file: mockState.autoUpdater!.installerPath,
      downloadedFileInfo: { isAdminRightsRequired: true },
    }
    const requestSpy = vi.spyOn(h.quit, 'request')

    await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
    await flushMicrotasks()
    const hostAwaiting = h.updater.getStatus()
    expect(hostAwaiting.phase).toBe('awaiting_host_confirmation')
    expect(requestSpy).toHaveBeenCalledTimes(1)

    h.updater.restartConfirmed()
    expect(requestSpy).toHaveBeenCalledTimes(1)
    expect(h.updater.getStatus().phase).toBe('awaiting_host_confirmation')
    expect(h.updater.getStatus().requestId).toBe(hostAwaiting.requestId)
    expect(h.updater.getStatus().outcome).toBeNull()

    finishUac({
      kind: 'cancelled',
      code: 'host_confirmation_cancelled',
      exitCode: 1223,
      message: 'Windows system confirmation was cancelled on the host',
    })
    await flushMicrotasks()
    expect(h.updater.getStatus().phase).toBe('cancelled')
  })

  it('guards restartConfirmed() during active restarting phase (#7607)', async () => {
    let finishShutdown!: () => void
    const h = createHarness({ confirmQuitWhileRunning: false })
    h.shutDown.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishShutdown = resolve
        }),
    )
    await makeUpdateReady(h.updater)
    const requestSpy = vi.spyOn(h.quit, 'request')

    h.updater.restartConfirmed()
    await flushMicrotasks()
    const restarting = h.updater.getStatus()
    expect(restarting.phase).toBe('restarting')
    expect(requestSpy).toHaveBeenCalledTimes(1)

    h.updater.restartConfirmed()
    expect(requestSpy).toHaveBeenCalledTimes(1)
    expect(h.updater.getStatus().phase).toBe('restarting')
    expect(h.updater.getStatus().requestId).toBe(restarting.requestId)
    expect(h.updater.getStatus().outcome).toBeNull()

    finishShutdown()
    await flushMicrotasks()
    expect(mockState.autoUpdater!.quitAndInstall).toHaveBeenCalledWith(true, true)
  })

  it('escalates busy-query timeout and exits waiting_for_idle cleanly on prolonged unresponsive queries without falsely restarting (#7740)', async () => {
    vi.useFakeTimers()
    try {
      const seenTimeouts: number[] = []
      let mode: 'timeout' | 'slow-idle' | 'busy' = 'timeout'
      let clock = 1_770_000_000_000
      const h = createHarness({
        sessions: [BUSY_SESSION],
        waitBusyStallMs: 15_000,
        now: () => clock,
        waitableSessions: async (timeoutMs = 2_000) => {
          seenTimeouts.push(timeoutMs)
          if (mode === 'timeout') return null
          if (mode === 'slow-idle') {
            // Simulates a host whose agent-host needs > 2000ms under load and succeeds once escalated.
            return timeoutMs >= 4_000 ? 0 : null
          }
          return 1
        },
        busyTerminals: async () => 0,
      })
      await makeUpdateReady(h.updater)

      // 1. Enter waiting_for_idle and observe escalating timeouts (2000 -> 4000 -> 8000 -> 10000).
      await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
      await flushMicrotasks()
      const req1 = h.updater.getStatus().confirmation!.requestId
      await h.admin.answer(DEVICE_A, 'updates.confirm', { requestId: req1, action: 'whenIdle' })
      await flushMicrotasks()
      expect(h.updater.getStatus().phase).toBe('waiting_for_idle')

      // Advance across 4 timed-out polls (3s poll interval each) without hitting stall bound yet.
      for (let i = 0; i < 3; i++) {
        clock += 3_000
        await vi.advanceTimersByTimeAsync(3_050)
      }
      expect(seenTimeouts.slice(0, 4)).toEqual([2_000, 4_000, 8_000, 10_000])
      expect(h.updater.getStatus().phase).toBe('waiting_for_idle')
      expect(h.shutDown).not.toHaveBeenCalled()

      // 2. Once stalled past waitBusyStallMs (>= 5 consecutive unknown polls), exit waiting_for_idle
      // cleanly into ready/failed instead of hanging forever, without calling shutDown/quitAndInstall.
      clock += 10_000
      await vi.advanceTimersByTimeAsync(3_050)
      await flushMicrotasks()

      const stalled = h.updater.getStatus()
      expect(stalled.state.kind).toBe('ready')
      expect(stalled.phase).toBe('failed')
      expect(stalled.restartWhenIdle).toBeNull()
      expect(stalled.outcome).toMatchObject({
        kind: 'failed',
        code: 'restart_failed',
        by: 'host',
      })
      expect(h.shutDown).not.toHaveBeenCalled()
      expect(mockState.autoUpdater!.quitAndInstall).not.toHaveBeenCalled()

      // 3. Subsequent remote updates.restart recovers cleanly; once escalated timeout >= 4000ms
      // succeeds, escalation resets and confirmed idle restarts cleanly.
      seenTimeouts.length = 0
      mode = 'slow-idle'
      await h.admin.answer(DEVICE_A, 'updates.restart', undefined)
      await flushMicrotasks()
      const req2 = h.updater.getStatus().confirmation!.requestId
      await h.admin.answer(DEVICE_A, 'updates.confirm', { requestId: req2, action: 'whenIdle' })
      await flushMicrotasks()

      // First poll uses 2000ms (returns null), second uses 4000ms (returns 0 -> idle poll 1/2, resets timeout to 2000ms).
      clock += 3_000
      await vi.advanceTimersByTimeAsync(3_050)
      expect(seenTimeouts.slice(0, 2)).toEqual([2_000, 4_000])
      expect(h.shutDown).not.toHaveBeenCalled()

      // Allow the reset 2000ms poll to succeed as confirmed idle (2/2).
      mode = 'busy'
      clock += 3_000
      await vi.advanceTimersByTimeAsync(3_050)
      expect(seenTimeouts[2]).toBe(2_000)
      expect(h.shutDown).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('refreshes stale desktop awaiting_confirmation on idle/offline/TTL and adopts auto-downloads so remote updates.confirm succeeds (#7740)', async () => {
    // Part A: Adopting an already-running automatic background download transfers ownership to
    // DEVICE_A so completion opens confirmation for DEVICE_A instead of rejecting with forbidden.
    let resolveAutoDownload!: () => void
    let clock = 1_770_000_000_000
    const autoH = createHarness({
      sessions: [BUSY_SESSION],
      automatic: 'download',
      now: () => clock,
      confirmationTimeoutMs: 60_000,
      initiatorOfflineGraceMs: 10_000,
      confirmationPollMs: 600_000,
    })
    mockState.autoUpdater!.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: true,
      updateInfo: { version: '0.1.85', files: [] },
    })
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          resolveAutoDownload = () => {
            mockState.autoUpdater!.emit('update-downloaded', { version: '0.1.85' })
            resolve([])
          }
        }),
    )
    await autoH.updater.check()
    await flushMicrotasks()
    expect(autoH.updater.getStatus().state.kind).toBe('downloading')
    expect(autoH.updater.getStatus().initiator).toBeNull()

    // Remote DEVICE_A triggers updates.download while auto-download is active -> adopts initiator.
    const adopted = await autoH.admin.answer(DEVICE_A, 'updates.download', undefined)
    expect('result' in adopted).toBe(true)
    expect((adopted as { result: UpdateStatus }).result.initiator).toEqual({
      kind: 'remote',
      deviceId: DEVICE_A,
      deviceName: 'iPhone A',
    })

    // Download completes -> opens awaiting_confirmation owned by DEVICE_A -> updates.confirm('now') succeeds!
    resolveAutoDownload()
    await flushMicrotasks()
    const awaiting = autoH.updater.getStatus()
    expect(awaiting.phase).toBe('awaiting_confirmation')
    expect(awaiting.confirmation?.initiator).toEqual({
      kind: 'remote',
      deviceId: DEVICE_A,
      deviceName: 'iPhone A',
    })
    const confirmed = await autoH.admin.answer(DEVICE_A, 'updates.confirm', {
      requestId: awaiting.confirmation!.requestId,
      action: 'now',
    })
    expect('result' in confirmed).toBe(true)
    await flushMicrotasks()
    expect(autoH.captureUpdateResume).toHaveBeenCalledWith(5_000)
    expect(autoH.shutDown).toHaveBeenCalledTimes(1)

    // Part B: Stale desktop confirmation clears back to ready when host becomes idle or the
    // initiating device goes offline past grace or TTL expires, unblocking DEVICE_B.
    const win = makeFakeWindow({ id: 301 })
    mockState.currentWindow = win
    let deviceAOnline = true
    const staleH = createHarness({
      sessions: [BUSY_SESSION],
      now: () => clock,
      isInitiatorOnline: (id) => (id === DEVICE_A ? deviceAOnline : true),
      confirmationTimeoutMs: 60_000,
      initiatorOfflineGraceMs: 10_000,
      confirmationPollMs: 600_000,
    })
    await makeUpdateReady(staleH.updater)

    // 1. Local confirmation clears once busy work finishes so DEVICE_B can restart cleanly.
    staleH.updater.restart()
    await flushMicrotasks()
    expect(staleH.updater.getStatus().phase).toBe('awaiting_confirmation')
    const localReqId = staleH.updater.getStatus().confirmation!.requestId

    staleH.setBusySessions([])
    const staleConfirm = await staleH.admin.answer(DEVICE_B, 'updates.confirm', {
      requestId: localReqId,
      action: 'now',
    })
    expect(staleConfirm).toMatchObject({ error: { code: 'conflict' } })
    expect(staleH.updater.getStatus().phase).toBe('ready')
    expect(staleH.updater.getStatus().confirmation).toBeNull()

    // 2. Remote confirmation owned by DEVICE_A clears once DEVICE_A stays offline past grace,
    // allowing DEVICE_B to initiate updates.restart and confirm cleanly.
    staleH.setBusySessions([BUSY_SESSION])
    await staleH.admin.answer(DEVICE_A, 'updates.restart', undefined)
    await flushMicrotasks()
    expect(staleH.updater.getStatus().phase).toBe('awaiting_confirmation')
    const reqA = staleH.updater.getStatus().confirmation!.requestId

    // DEVICE_A goes offline; within grace window DEVICE_B is still forbidden.
    deviceAOnline = false
    staleH.setRemoteStatus({
      ...makeRemoteStatus([
        { id: DEVICE_A, name: 'iPhone A' },
        { id: DEVICE_B, name: 'iPhone B' },
      ]),
      online: [DEVICE_B],
    })
    await flushMicrotasks()
    clock += 5_000
    expect(
      await staleH.admin.answer(DEVICE_B, 'updates.confirm', { requestId: reqA, action: 'now' }),
    ).toMatchObject({ error: { code: 'forbidden' } })

    // Past offline grace window, updates.restart clears the stale confirmation and accepts DEVICE_B.
    clock += 6_000
    const takeover = await staleH.admin.answer(DEVICE_B, 'updates.restart', undefined)
    expect('result' in takeover).toBe(true)
    expect((takeover as { result: UpdateStatus }).result.phase).toBe('accepted')
    await flushMicrotasks()

    const awaitingB = staleH.updater.getStatus()
    expect(awaitingB.phase).toBe('awaiting_confirmation')
    expect(awaitingB.confirmation?.initiator.deviceId).toBe(DEVICE_B)

    // 3. Hard TTL expiry also clears an unanswered confirmation back to ready.
    clock += 61_000
    const statusAfterTtl = await staleH.admin.answer(DEVICE_B, 'updates.status', undefined)
    expect(statusAfterTtl).toMatchObject({
      result: { phase: 'ready', confirmation: null },
    })
  })
})
