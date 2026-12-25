// The web client's entry. It loads the channel's primitives, then shows the pairing page or the
// app over a connection to the host that served this page; the hosted build goes its own way,
// through the relay. The renderer's modules read `window.kettu` as they load, so it is set before
// any of them is imported.

import '@shared/url-parse-polyfill'
// Before any store reads what it kept by a project's folder.
import '../lib/project-moves-start'
import './web.css'

import type { KettuApi } from '@shared/ipc'
import { matchLocale } from '@shared/locale'
import { isLocalHost } from '@shared/remote/address'
import { generateKeyPair } from '@shared/remote/noise'
import type { PairingPayload } from '@shared/remote/pairing'
import { loadPlatformPrimitives } from '@shared/remote/primitives'
import { devicePlatform, pageAddress } from './browser-env'
import { installStaleChunkReload, stripRefreshQueryParam } from './cache-refresh'
import { browserDevice, deviceName } from './device-name'
import { followKeyboard } from './keyboard-inset'
import { channelUrl, claimFeature, dialWebSocket } from '@shared/remote/link'
import type { Paired, PairProgress } from '@shared/remote/pair'
import { PLUGIN_FRAMES_FEATURE } from '@shared/remote/protocol'
import type { PairingNotice } from './pairing-page'
import { readPairingLink } from './pairing-controller'
import { hasPluginShell } from './plugin-shell'
import { WebLockManager, startIdleAutoLock } from './lock'
import { hasWebAppMounted, registerWebTeardown, runWebTeardown } from './lock-lifecycle'
import { WebSettings } from './settings'
import { keepStorage, loadDevice, saveDevice, type WebDevice } from './storage'

/** Why the page went back to pairing, for the page it reloads into. */
const NOTICE_KEY = 'kettu.notice'

function storage(kind: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    return window[kind]
  } catch {
    return null
  }
}

stripRefreshQueryParam()
installStaleChunkReload()
followKeyboard()

const pluginShell = hasPluginShell()
const settings = new WebSettings(storage('localStorage'))
const lockManager = new WebLockManager()
const browser = browserDevice(navigator.userAgent, navigator.maxTouchPoints)
const client = { kind: 'web', version: __KETTU_VERSION__, platform: browser.platform }
const root = document.getElementById('root')!

window.kettu = {
  platform: devicePlatform(navigator),
  client: 'web',
  ...(__KETTU_HOSTED__ ? { hosted: true } : {}),
  ...(__KETTU_RELAY_BUILD__ ? { relayPage: true } : {}),
  clientVersion: __KETTU_VERSION__,
  systemLocale: matchLocale(navigator.languages),
  webLock: {
    getState: () => lockManager.getState(),
    enable: (password, autoLockMinutes) => lockManager.enable(password, autoLockMinutes),
    changePassword: (currentPassword, newPassword) =>
      lockManager.changePassword(currentPassword, newPassword),
    disable: (currentPassword) => lockManager.disable(currentPassword),
    setAutoLock: (minutes) => lockManager.setAutoLock(minutes),
    lock: () => lockManager.lockNow(),
    onChanged: (listener) => lockManager.onChanged(listener),
  },
  settings: {
    get: async () => settings.get(),
    update: async (patch) => settings.update(patch),
    onChanged: (listener) => settings.onChanged(listener),
  },
} as KettuApi

const dial = dialWebSocket(channelUrl(location))

async function showPairing(device: WebDevice | null, notice: PairingNotice): Promise<void> {
  const [{ createRoot }, { PairingPage }, { pair }, { initSettings }] = await Promise.all([
    import('react-dom/client'),
    import('./pairing-page'),
    import('@shared/remote/pair'),
    import('@renderer/stores/settings'),
  ])
  await initSettings()
  const name = deviceName(browser)
  const page = createRoot(root)
  const stopTeardown = registerWebTeardown(() => page.unmount())
  const onPair = async (
    code: PairingPayload,
    progress: (state: PairProgress) => void,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (signal?.aborted) return false
    const key = device?.key ?? (await generateKeyPair())
    if (signal?.aborted) return false
    const paired = await pair(
      {
        dial: dialWebSocket(channelUrl(location), signal),
        payload: code,
        key,
        client,
        device: { name, model: browser.browser },
        ...(signal ? { signal } : {}),
      },
      progress,
    )
    if (!paired || signal?.aborted) {
      paired?.opened.channel.close()
      return false
    }
    const next: WebDevice = {
      key,
      host: {
        hostKey: code.hostKey,
        name: paired.welcome.host.name,
        deviceName: paired.welcome.device.name,
      },
    }
    await saveDevice(next)
    void keepStorage()
    // The code is spent; the address alone opens the app from now on.
    history.replaceState(null, '', '/')
    stopTeardown()
    page.unmount()
    await showApp(next, paired)
    return true
  }
  page.render(
    <PairingPage
      initial={readPairingLink(location)}
      notice={notice}
      deviceName={name}
      onPair={onPair}
    />,
  )
}

async function showApp(device: WebDevice, paired: Paired | null): Promise<void> {
  const { launchApp } = await import('./launch')
  let host = device.host!
  await launchApp(
    {
      dial,
      key: device.key,
      hostKey: host.hostKey,
      known: { name: host.name, deviceName: host.deviceName },
      paired,
      client,
      settings,
      address: pageAddress(location),
      dataLaneDirect: {
        dial,
        routeKind: isLocalHost(pageAddress(location).host) ? 'lan-direct' : 'direct',
      },
      storage: storage('localStorage'),
      forget: async (link) => {
        link.stop()
        await saveDevice({ key: device.key, host: null })
        location.replace('/')
      },
      removed: () => {
        void saveDevice({ key: device.key, host: null }).finally(() => {
          storage('sessionStorage')?.setItem(NOTICE_KEY, 'removed')
          location.replace('/')
        })
      },
      // The names the next start shows until the host's welcome says them again.
      remember: ({ name, deviceName }) => {
        if (name === host.name && deviceName === host.deviceName) return
        host = { ...host, name, deviceName }
        void saveDevice({ ...device, host })
      },
    },
    root,
  )
}

let stopIdleMonitor: (() => void) | null = null
let lockScreenShown = false
let lockAutoMinutes = 0
let lockEnabled = false

function restartIdleMonitor(): void {
  stopIdleMonitor?.()
  stopIdleMonitor = null
  if (!lockEnabled || lockAutoMinutes <= 0 || lockScreenShown) return
  stopIdleMonitor = startIdleAutoLock({
    getTimeoutMs: () => (lockEnabled && lockAutoMinutes > 0 ? lockAutoMinutes * 60_000 : 0),
    onTimeout: () => lockManager.lockNow(),
  })
}

async function showLockScreen(onUnlocked: () => Promise<void> | void): Promise<void> {
  if (lockScreenShown) return
  lockScreenShown = true
  stopIdleMonitor?.()
  stopIdleMonitor = null
  runWebTeardown()
  root.replaceChildren()
  const [{ createRoot }, { WebLockScreen }, { initSettings }] = await Promise.all([
    import('react-dom/client'),
    import('./lock-screen'),
    import('@renderer/stores/settings'),
  ])
  await initSettings()
  const page = createRoot(root)
  page.render(
    <WebLockScreen
      lockManager={lockManager}
      onUnlocked={() => {
        lockScreenShown = false
        page.unmount()
        void onUnlocked()
      }}
    />,
  )
}

async function bootUnlocked(): Promise<void> {
  const current = await lockManager.getState()
  lockEnabled = current.enabled
  lockAutoMinutes = current.autoLockMinutes
  restartIdleMonitor()
  // Before the first hello, which is where the host learns of it.
  if (await pluginShell) {
    claimFeature(PLUGIN_FRAMES_FEATURE)
    window.kettu.frameShell = true
  }
  // A constant of the build, so the served page carries none of the hosted code.
  if (__KETTU_HOSTED__) {
    const { startHosted } = await import('./hosted/start')
    return startHosted({ settings, browser, client, root })
  }
  if (__KETTU_RELAY_BUILD__) {
    const { startRelayPage } = await import('./relay/start')
    return startRelayPage({ settings, browser, client, root })
  }
  const payload = readPairingLink(location)
  const device = await loadDevice().catch((error: unknown) => {
    console.error('Could not read what this browser keeps', error)
    return null
  })
  const notices = storage('sessionStorage')
  const notice = notices?.getItem(NOTICE_KEY) === 'removed' ? 'removed' : null
  notices?.removeItem(NOTICE_KEY)
  if (device?.host && !payload) return showApp(device, null)
  return showPairing(device, notice)
}

async function start(): Promise<void> {
  await loadPlatformPrimitives()
  lockManager.onChanged((next) => {
    lockEnabled = next.enabled
    lockAutoMinutes = next.autoLockMinutes
    restartIdleMonitor()
  })
  lockManager.onLocked(() => {
    void showLockScreen(() => {
      if (hasWebAppMounted()) {
        location.reload()
      } else {
        void bootUnlocked()
      }
    })
  })
  lockManager.onReset(() => {
    runWebTeardown()
    location.replace('/')
  })
  const bootState = await lockManager.checkBootState().catch(() => 'disabled' as const)
  if (bootState === 'locked') {
    await showLockScreen(() => bootUnlocked())
    return
  }
  await bootUnlocked()
}

void start()
