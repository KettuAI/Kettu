import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CancellationToken, type Provider } from 'electron-updater'
import { DEV_BROWSER_EXTENSION_ID } from '@shared/browser-host'
import { guardKettuFetch, isKettuServiceUrl } from '@shared/kettu-hosts'
import { Account } from './account'
import { AccountApi } from './account/service'
import { accountFile, readAccount, writeAccount } from './account/store'
import { AppStateStore } from './app-state'
import { BetaVerificationService } from './beta-verification'
import { BrowserExtensionUpdater } from './browser/extension-updates'
import type { Logger } from './log'
import { ClientNativePluginHost } from './native-plugins/host'
import {
  mirrorSourcesFromSignedList,
  type NativePluginFetchResponse,
} from './native-plugins/manifest'
import { recallReader } from './native-plugins/recalls'
import { runMarketCall } from './market-api'
import { createDesktopNetworkGate, reconcileDesktopAccountChange } from './onboarding-network-gate'
import { RelayFeatures, RelayToken, readRelayFeatures } from './relay-token'
import type { IdentityCipher } from './remote-identity'
import { RemoteOffers } from './remote-offer'
import { SettingsStore } from './settings'
import { sourcesProvider } from './update-provider'

const requireFromUpdater = createRequire(createRequire(import.meta.url).resolve('electron-updater'))
const { CancellationError } = requireFromUpdater('builder-util-runtime') as {
  CancellationError: new () => Error
}

interface InterceptedRequest {
  layer: 'fetch' | 'updater-http' | 'http' | 'https'
  url: string
}

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }

const plainCipher: IdentityCipher = {
  available: async () => false,
  encrypt: async (text) => Buffer.from(text),
  decrypt: async (encrypted) => ({ result: encrypted.toString(), shouldReEncrypt: false }),
  plainText: () => true,
}

const networkState = vi.hoisted(() => ({
  recorded: [] as InterceptedRequest[],
  appEmitter: null as EventEmitter | null,
  squirrel: null as EventEmitter | null,
  autoUpdater: null as FakeAutoUpdater | null,
}))

class FakeProviderBase {
  protected readonly executor = {
    downloadToBuffer: async (url: URL) => {
      networkState.recorded.push({ layer: 'updater-http', url: url.toString() })
      throw new Error(`blocked in test: ${url.toString()}`)
    },
    request: async (options: { hostname?: string; path?: string; protocol?: string }) => {
      const protocol = options.protocol ?? 'https:'
      const url = `${protocol}//${options.hostname ?? ''}${options.path ?? ''}`
      networkState.recorded.push({ layer: 'updater-http', url })
      throw new Error(`blocked in test: ${url}`)
    },
    download: async (url: URL) => {
      networkState.recorded.push({ layer: 'updater-http', url: url.toString() })
      throw new Error(`blocked in test: ${url.toString()}`)
    },
  }
  getDefaultChannelName(): string {
    return 'latest-mac'
  }
}

class FakeAutoUpdater extends EventEmitter {
  logger: { info(m?: unknown): void; warn(m?: unknown): void; error(m?: unknown): void } | null =
    null
  allowPrerelease = false
  allowDowngrade = false
  autoDownload = false
  autoInstallOnAppQuit = false
  disableDifferentialDownload = false
  disableWebInstaller = true
  netSession = {
    setProxy: vi.fn(async () => {}),
    clearAuthCache: vi.fn(async () => {}),
    fetch: (url: string, init?: RequestInit) => globalThis.fetch(url, init),
  }
  private providerInstance: InstanceType<ReturnType<typeof sourcesProvider>> | null = null
  setFeedURL = vi.fn((options: { updateProvider?: new (...args: unknown[]) => unknown }) => {
    if (options.updateProvider) {
      this.providerInstance = new options.updateProvider(options, this, {}) as InstanceType<
        ReturnType<typeof sourcesProvider>
      >
    }
  })
  checkForUpdates = vi.fn(async () => {
    this.emit('checking-for-update')
    try {
      const info = await this.providerInstance!.getLatestVersion()
      return { isUpdateAvailable: false, updateInfo: info }
    } catch (error) {
      this.emit('error', error)
      throw error
    }
  })
  downloadUpdate = vi.fn(async () => [])
  quitAndInstall = vi.fn()
}

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  const emitter = (networkState.appEmitter ??= new Emitter())
  const squirrel = (networkState.squirrel ??= new Emitter())
  return {
    app: Object.assign(emitter, {
      name: 'Kettu',
      isPackaged: true,
      getVersion: () => '0.1.109',
      getPath: () => '/tmp/kettu-onboarding-main-test',
      quit: vi.fn(),
      hide: vi.fn(),
      relaunch: vi.fn(),
      commandLine: { hasSwitch: () => false, getSwitchValue: () => '' },
      isInApplicationsFolder: () => true,
      moveToApplicationsFolder: () => true,
    }),
    autoUpdater: squirrel,
    BrowserWindow: {
      getAllWindows: () => [],
      getFocusedWindow: () => null,
    },
    dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) },
    shell: { openPath: vi.fn(async () => '') },
  }
})

vi.mock('./auto-updater', () => ({
  loadAutoUpdater: async () => ({
    autoUpdater: networkState.autoUpdater!,
    CancellationToken,
    CancellationError,
    Provider: FakeProviderBase as unknown as typeof Provider,
  }),
}))

vi.mock('./events', () => ({
  broadcast: vi.fn(),
}))

vi.stubEnv('MAIN_VITE_UPDATE_MODE', 'install')

const { Updater } = await import('./updater')

const realSetTimeout = globalThis.setTimeout

async function flushAsync(): Promise<void> {
  // Let dynamic imports, fs I/O, and promise chains settle without advancing fake timers.
  for (let i = 0; i < 6; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(0)
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) return
    await new Promise<void>((resolve) => realSetTimeout(resolve, 10))
  }
}

interface MainStartupRig {
  settings: SettingsStore
  updater: InstanceType<typeof Updater>
  nativePlugins: ClientNativePluginHost
  extensionUpdater: BrowserExtensionUpdater
  account: Account
  relayToken: RelayToken
  remoteOffers: RemoteOffers
  betaVerification: BetaVerificationService
  stop: () => Promise<void>
}

async function bootMainServices(
  dir: string,
  options: { withOfflineExtension?: boolean } = {},
): Promise<MainStartupRig> {
  const settings = await SettingsStore.load(dir)
  const appState = await AppStateStore.load(dir)
  const accountBase = 'https://www.kettu.sh'
  const networkGate = createDesktopNetworkGate(() => settings.get(), accountBase)
  const { modeSelected, cloudOn, marketCatalogOn } = networkGate
  const rawFetch = (url: string, init?: RequestInit): Promise<Response> =>
    globalThis.fetch(url, init)
  const accountFetch = guardKettuFetch(rawFetch, cloudOn, [accountBase])
  const marketPublicFetch = guardKettuFetch(rawFetch, cloudOn, [accountBase], {
    publicMarketplace: marketCatalogOn,
  })
  const callMarket = (call: Parameters<typeof runMarketCall>[0]) =>
    runMarketCall(call, {
      base: accountBase,
      fetch: accountFetch,
      anonymousFetch: marketPublicFetch,
      withToken: () => Promise.reject(new Error('signed_out')),
      signedOut: () => true,
      allowAnonymous: marketCatalogOn,
    })

  const account = await Account.load({
    file: accountFile(dir),
    api: new AccountApi(accountBase, accountFetch),
    cipher: plainCipher,
    clientInfo: async () => ({
      kind: 'desktop',
      name: 'Test',
      os: 'darwin',
      arch: 'arm64',
      version: '0.1.109',
    }),
    deviceName: () => 'Test',
    locale: () => 'en',
    openBrowser: async () => {},
    bringToFront: () => {},
    avatar: async () => null,
    failureText: () => 'Failed',
    cloud: cloudOn,
    changed: () => {},
    log: silent,
    refreshRetryDelaysMs: [],
  })

  const signedIn = () => account.status().state === 'signed-in'
  const accountInUse = () => cloudOn() && signedIn()
  const mainRelay = new RelayFeatures(() => readRelayFeatures('https://relay.kettu.sh'))
  const relayToken = new RelayToken({
    current: (refused) => account.currentToken(refused),
    exchange: async () => ((await mainRelay.has('relay-tokens')) ? account.relayToken() : null),
    signedIn: accountInUse,
    needed: () => true,
    send: () => {},
  })
  const remoteOffers = new RemoteOffers({
    eligible: () => accountInUse(),
    clients: () => account.clients(),
    asked: () => appState.get().askedClients,
    keepAsked: (ids) => appState.update({ askedClients: ids }),
    changed: () => {},
  })

  const guardedFetch = guardKettuFetch(rawFetch, cloudOn)
  const optionalInitFetch = (url: string, init?: RequestInit): Promise<Response> =>
    guardedFetch(url, init ?? {})

  const updater = new Updater({
    appState,
    settings: () => settings.get(),
    requestRestart: () => false,
    waitableSessions: async () => 0,
    requestMove: () => false,
    userDataDir: dir,
    platform: 'darwin',
    arch: 'arm64',
    checkBundleWritable: async () => {},
    deviceOf: async () => 1,
    fetchReleaseNotes: optionalInitFetch,
  })

  const nativePlugins = new ClientNativePluginHost({
    baseDir: join(dir, 'native-plugins'),
    appVersion: '0.1.109',
    platform: 'darwin',
    arch: 'arm64',
    route: () => {
      const mirrors = mirrorSourcesFromSignedList(appState.get().updateSources)
      return {
        downloadSource: settings.get().updates.source,
        cloudEnabled: cloudOn(),
        mirrorSources: mirrors.mirrorSources,
        connectTimeoutMs: mirrors.connectTimeoutMs,
        stallTimeoutMs: mirrors.stallTimeoutMs,
      }
    },
    fetcher: optionalInitFetch as unknown as (
      url: string,
      init?: { headers?: Record<string, string>; signal?: AbortSignal },
    ) => Promise<NativePluginFetchResponse>,
    recalls: recallReader({ call: callMarket, allowed: marketCatalogOn, log: () => {} }),
  })
  await nativePlugins.init()

  const extensionUpdater = new BrowserExtensionUpdater({
    appVersion: '0.1.109',
    platform: 'darwin',
    arch: 'arm64',
    fetch: optionalInitFetch,
    settings: () => settings.get(),
    appState,
    listInstances: () =>
      options.withOfflineExtension
        ? [
            {
              instanceId: 'inst-1',
              profileName: 'Default',
              browserId: 'chrome',
              browserName: 'Google Chrome',
              browserVersion: '130',
              extensionVersion: '0.1.0',
              extensionId: DEV_BROWSER_EXTENSION_ID,
              activeTabs: 1,
              isDefault: true,
            },
          ]
        : [],
    downloadsDir: () => join(dir, 'downloads'),
    revealPath: () => {},
    onChanged: () => {},
    log: () => {},
  })

  const betaVerification = new BetaVerificationService({
    appState,
    currentVersion: () => '0.1.109',
    isSignedIn: signedIn,
    isCloudEnabled: cloudOn,
    isBetaChannel: () => settings.get().updates.channel === 'beta',
    fetchStatus: (version) => account.betaStatus(version),
    submitVote: (input) => account.betaVote(input),
    log: silent,
  })

  settings.onChange((next, changed) => {
    const transition = networkGate.observeChange(next)
    if (changed.has('cloud') || transition.effectiveCloudChanged) {
      reconcileDesktopAccountChange(account, next, transition)
      relayToken.update()
      void remoteOffers.check()
      betaVerification.onAccountOrCloudChanged()
    }
    if (transition.modeJustSelected) {
      nativePlugins.startBackgroundUpdateChecks({ immediate: true })
    } else if (transition.modeSelectionChanged && !transition.nextModeSelected) {
      nativePlugins.stopBackgroundUpdateChecks()
    }
    updater.settingsChanged(next, changed)
    if (changed.has('updates') || changed.has('cloud') || transition.modeSelectionChanged) {
      extensionUpdater.settingsChanged()
    }
  })

  // Startup sequence mirroring src/main/index.ts.
  if (modeSelected() && !settings.get().cloud.enabled && account.status().state !== 'signed-out') {
    void account.signOut()
  }
  if (accountInUse()) void account.syncClientName()
  relayToken.update()
  remoteOffers.start()
  updater.start()
  extensionUpdater.start()
  betaVerification.start()
  if (modeSelected()) {
    nativePlugins.startBackgroundUpdateChecks({ immediate: false })
  }

  return {
    settings,
    updater,
    nativePlugins,
    extensionUpdater,
    account,
    relayToken,
    remoteOffers,
    betaVerification,
    stop: async () => {
      updater.systemShutdown()
      extensionUpdater.stop()
      betaVerification.stop()
      remoteOffers.stop()
      relayToken.stop()
      account.stop()
      await nativePlugins.dispose()
      await settings.flush()
      await appState.flush()
    },
  }
}

describe('fresh onboarding network isolation in main process', () => {
  let dir: string
  let rig: MainStartupRig | null = null

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-onboarding-main-'))
    networkState.recorded.length = 0
    networkState.autoUpdater = new FakeAutoUpdater()
    vi.useFakeTimers({
      toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'],
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        networkState.recorded.push({ layer: 'fetch', url })
        return new Response(JSON.stringify({ ok: false }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )

    vi.spyOn(http, 'request').mockImplementation(((input: string | URL | http.RequestOptions) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : `http://${input.hostname ?? input.host ?? ''}${input.path ?? ''}`
      networkState.recorded.push({ layer: 'http', url })
      throw new Error('Outbound http.request blocked in test')
    }) as typeof http.request)

    vi.spyOn(https, 'request').mockImplementation(((input: string | URL | http.RequestOptions) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : `https://${input.hostname ?? input.host ?? ''}${input.path ?? ''}`
      networkState.recorded.push({ layer: 'https', url })
      throw new Error('Outbound https.request blocked in test')
    }) as typeof https.request)
  })

  afterEach(async () => {
    if (rig) {
      await rig.stop()
      rig = null
    }
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('sends no Kettu server or update requests while a fresh install sits on onboarding', async () => {
    rig = await bootMainServices(dir, { withOfflineExtension: true })
    // Even if a browser extension connects or initAccount triggers check(), nothing leaves the app.
    rig.extensionUpdater.handleConnectionsChanged('connect')
    await rig.account.check()
    await rig.updater.check()

    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await flushAsync()

    expect(networkState.recorded.filter((req) => isKettuServiceUrl(req.url))).toEqual([])
    expect(networkState.recorded).toEqual([])
  })

  it('treats an aborted onboarding as unselected on the next launch even past choose or sign-in', async () => {
    await writeAccount(accountFile(dir), {
      profile: { id: 'acct-1', email: 'me@example.com', name: null, avatarUrl: null },
      subscription: 'active',
      token: 'refresh-1',
      encrypted: false,
      plainText: true,
    })
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 1,
        initialSetup: { done: true },
        onboarding: { done: false, step: 'sign-in' },
        cloud: { enabled: true },
      }),
    )

    rig = await bootMainServices(dir, { withOfflineExtension: true })
    expect(rig.settings.get().onboarding).toEqual({ done: false, step: 'choose' })
    await rig.account.check()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await flushAsync()

    expect(networkState.recorded).toEqual([])
    // Stored account is preserved while undecided so picking Account next can still use it.
    expect(await readAccount(accountFile(dir), () => {})).not.toBeNull()
  })

  it('checks updates only from GitHub immediately after selecting Local mode, never contacting Kettu', async () => {
    rig = await bootMainServices(dir, { withOfflineExtension: true })
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(networkState.recorded).toEqual([])

    rig.settings.update({ cloud: { enabled: false }, onboarding: { step: 'agents' } })
    await flushAsync()
    await waitForCondition(
      () =>
        networkState.recorded.some((req) =>
          req.url.startsWith('https://github.com/KettuAI/Kettu/releases/'),
        ) &&
        networkState.recorded.some((req) =>
          req.url.startsWith(
            'https://github.com/KettuAI/plugins/releases/download/dynamic-island-latest/',
          ),
        ) &&
        networkState.recorded.some((req) =>
          req.url.startsWith(
            'https://api.github.com/repos/KettuAI/browser-extension/releases/latest',
          ),
        ),
    )

    const kettuRequests = networkState.recorded.filter((req) => isKettuServiceUrl(req.url))
    expect(kettuRequests).toEqual([])
    const urls = networkState.recorded.map((req) => req.url)
    expect(urls.some((url) => url.startsWith('https://github.com/KettuAI/Kettu/releases/'))).toBe(
      true,
    )
    expect(
      urls.some((url) =>
        url.startsWith(
          'https://github.com/KettuAI/plugins/releases/download/dynamic-island-latest/',
        ),
      ),
    ).toBe(true)
    expect(
      urls.some((url) =>
        url.startsWith('https://api.github.com/repos/KettuAI/browser-extension/releases/latest'),
      ),
    ).toBe(true)
  })

  it('catches up startup checks and account refresh immediately after selecting Account mode', async () => {
    await writeAccount(accountFile(dir), {
      profile: { id: 'acct-1', email: 'me@example.com', name: null, avatarUrl: null },
      subscription: 'active',
      token: 'refresh-1',
      encrypted: false,
      plainText: true,
    })
    rig = await bootMainServices(dir, { withOfflineExtension: true })
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(networkState.recorded).toEqual([])

    rig.settings.update({ cloud: { enabled: true }, onboarding: { step: 'sign-in' } })
    await flushAsync()
    await waitForCondition(
      () =>
        networkState.recorded.some((req) =>
          req.url.startsWith('https://download.kettu.sh/sources.json'),
        ) &&
        networkState.recorded.some((req) =>
          req.url.startsWith('https://download.kettu.sh/latest/download/latest-mac.yml'),
        ) &&
        networkState.recorded.some((req) =>
          req.url.startsWith(
            'https://download.kettu.sh/native-plugins/sh.kettu.dynamic-island/latest/manifest.json',
          ),
        ) &&
        networkState.recorded.some((req) =>
          req.url.startsWith('https://download.kettu.sh/browser-extension/latest.json'),
        ) &&
        networkState.recorded.some((req) =>
          req.url.startsWith('https://www.kettu.sh/api/oauth/token'),
        ),
    )

    const urls = networkState.recorded.map((req) => req.url)
    expect(urls.some((url) => url.startsWith('https://download.kettu.sh/sources.json'))).toBe(true)
    expect(
      urls.some((url) =>
        url.startsWith('https://download.kettu.sh/latest/download/latest-mac.yml'),
      ),
    ).toBe(true)
    expect(
      urls.some((url) =>
        url.startsWith(
          'https://download.kettu.sh/native-plugins/sh.kettu.dynamic-island/latest/manifest.json',
        ),
      ),
    ).toBe(true)
    expect(
      urls.some((url) => url.startsWith('https://download.kettu.sh/browser-extension/latest.json')),
    ).toBe(true)
    expect(urls.some((url) => url.startsWith('https://www.kettu.sh/api/oauth/token'))).toBe(true)
  })

  it('keeps legacy upgraded Account and Local installs receiving updates normally on startup', async () => {
    // Pre-onboarding user (no onboarding or cloud keys): receives normal Kettu + GitHub updates.
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({ version: 1, initialSetup: { done: true }, general: { language: 'en' } }),
    )
    rig = await bootMainServices(dir)
    await vi.advanceTimersByTimeAsync(35_000)
    await flushAsync()

    expect(
      networkState.recorded.some((req) =>
        req.url.startsWith('https://download.kettu.sh/sources.json'),
      ),
    ).toBe(true)

    await rig.stop()
    rig = null
    networkState.recorded.length = 0
    networkState.autoUpdater = new FakeAutoUpdater()

    // Completed Local-mode user: receives GitHub-only updates with zero Kettu requests.
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 1,
        initialSetup: { done: true },
        onboarding: { done: true, step: 'agents' },
        cloud: { enabled: false },
      }),
    )
    rig = await bootMainServices(dir)
    await vi.advanceTimersByTimeAsync(35_000)
    await flushAsync()

    expect(networkState.recorded.filter((req) => isKettuServiceUrl(req.url))).toEqual([])
    expect(
      networkState.recorded.some((req) =>
        req.url.startsWith('https://github.com/KettuAI/Kettu/releases/'),
      ),
    ).toBe(true)
  })

  it('cancels Kettu service URLs at the Electron webRequest layer while onboarding mode is unselected', async () => {
    const store = await SettingsStore.load(dir)
    const gate = createDesktopNetworkGate(() => store.get(), 'https://www.kettu.sh')
    let listener:
      | ((details: { url: string }, callback: (result: { cancel?: boolean }) => void) => void)
      | null = null
    const fakeSession = {
      webRequest: {
        onBeforeRequest: (
          fn: (details: { url: string }, callback: (result: { cancel?: boolean }) => void) => void,
        ) => {
          listener = fn
        },
      },
    }
    gate.guardSessions([fakeSession as unknown as Electron.Session])
    expect(listener).not.toBeNull()

    const checkCancelled = (url: string): boolean => {
      let cancelled = false
      listener!({ url }, (res) => {
        cancelled = res.cancel === true
      })
      return cancelled
    }

    expect(checkCancelled('https://download.kettu.sh/sources.json')).toBe(true)
    expect(checkCancelled('https://www.kettu.sh/api/v1/me')).toBe(true)
    expect(checkCancelled('https://relay.kettu.sh/v1')).toBe(true)
    expect(checkCancelled('https://share.kettu.page/doc')).toBe(true)
    expect(checkCancelled('https://github.com/KettuAI/Kettu')).toBe(false)

    store.update({ cloud: { enabled: true }, onboarding: { step: 'sign-in' } })
    expect(checkCancelled('https://download.kettu.sh/sources.json')).toBe(false)
    expect(checkCancelled('https://www.kettu.sh/api/v1/me')).toBe(false)
  })
})
