import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostAttention } from '@shared/remote/host-admin'
import type { HostLink, LinkState } from '@shared/remote/link'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { notifyAttention, type BrowserNotifications } from './notifications'
import { WebPush } from './push'
import type { PushClick } from './push-store'
import { handlePush, type PushWorkerScope } from './push-worker'

const permissionAttention: HostAttention = {
  kind: 'permission',
  sessionId: 'sess-1',
  title: 'Permission needed',
  body: 'Allow running git status',
}

function throwingNotifications(): BrowserNotifications {
  const Ctor = function () {
    throw new TypeError('Notification constructor cannot be used in this context')
  } as unknown as BrowserNotifications
  Object.defineProperty(Ctor, 'permission', { value: 'granted', configurable: true })
  Ctor.requestPermission = vi.fn(async (): Promise<NotificationPermission> => 'granted')
  return Ctor
}

function fakeNotifications() {
  const instances: Array<{
    title: string
    options?: NotificationOptions
    onclick: ((this: Notification, ev: Event) => unknown) | null
    close: ReturnType<typeof vi.fn>
  }> = []
  const Ctor = vi.fn(function (title: string, options?: NotificationOptions) {
    const instance = {
      title,
      options,
      onclick: null as ((this: Notification, ev: Event) => unknown) | null,
      close: vi.fn(),
    }
    instances.push(instance)
    return instance
  }) as unknown as BrowserNotifications & ReturnType<typeof vi.fn>
  Object.defineProperty(Ctor, 'permission', { value: 'granted', configurable: true })
  Ctor.requestPermission = vi.fn(async (): Promise<NotificationPermission> => 'granted')
  return { Ctor, instances }
}

describe('web notifyAttention', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('uses serviceWorker registration.showNotification with tag and click data without calling the Notification constructor', async () => {
    const showNotification = vi.fn<(title: string, options?: NotificationOptions) => Promise<void>>(
      async () => undefined,
    )
    vi.stubGlobal('navigator', {
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ showNotification })),
      },
    })
    const open = vi.fn()

    const shown = await notifyAttention(permissionAttention, {
      notifications: throwingNotifications(),
      settings: () => DEFAULT_SETTINGS,
      inFront: () => false,
      open,
    })

    expect(shown).toBe(true)
    expect(showNotification).toHaveBeenCalledTimes(1)
    expect(showNotification).toHaveBeenCalledWith('Permission needed', {
      body: 'Allow running git status',
      tag: 'sess-1',
      silent: true,
      data: {
        type: 'kettu-notification-click',
        command: { kind: 'open-session', sessionId: 'sess-1' },
      } satisfies PushClick,
    })

    // A newer notice for the same session reuses the same tag to replace the older one.
    await notifyAttention(
      { ...permissionAttention, body: 'Allow running git diff' },
      {
        notifications: throwingNotifications(),
        settings: () => DEFAULT_SETTINGS,
        inFront: () => false,
        open,
      },
    )
    expect(showNotification).toHaveBeenCalledTimes(2)
    expect(showNotification.mock.calls[1]?.[1]?.tag).toBe('sess-1')
  })

  it('routes a click on a service-worker attention notification through push-worker and WebPush to open the session', async () => {
    const showNotification = vi.fn<(title: string, options?: NotificationOptions) => Promise<void>>(
      async () => undefined,
    )
    const swListeners = new Set<(event: MessageEvent) => void>()
    vi.stubGlobal('window', { isSecureContext: true })
    vi.stubGlobal('navigator', {
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ showNotification })),
        addEventListener: vi.fn((type: string, listener: (event: MessageEvent) => void) => {
          if (type === 'message') swListeners.add(listener)
        }),
      },
    })

    await notifyAttention(permissionAttention, {
      notifications: throwingNotifications(),
      settings: () => DEFAULT_SETTINGS,
      inFront: () => false,
      hostId: 'remote-host-2',
      open: vi.fn(),
    })

    const shownOptions = showNotification.mock.calls[0]?.[1] as
      (NotificationOptions & { data?: unknown }) | undefined
    expect(shownOptions?.tag).toBe('remote-host-2:sess-1')

    // Simulate the service worker handling notificationclick and messaging the page.
    let clickHandler: ((event: unknown) => void) | null = null
    const focus = vi.fn(async () => pageClient)
    const postMessage = vi.fn((data: unknown) => {
      for (const listener of swListeners) listener({ data } as MessageEvent)
    })
    const pageClient = { focused: false, focus, postMessage }
    const worker: PushWorkerScope = {
      registration: {} as ServiceWorkerRegistration,
      clients: {
        matchAll: vi.fn(async () => [pageClient]),
        openWindow: vi.fn(async () => null),
      },
      addEventListener: vi.fn((type: string, listener: (event: unknown) => void) => {
        if (type === 'notificationclick') clickHandler = listener
      }) as unknown as PushWorkerScope['addEventListener'],
    }
    handlePush(worker)

    // WebPush without WEB_PUSH_FEATURE synced (hostId still null) must still open local SW clicks.
    const link = {
      state: { kind: 'connecting' } as LinkState,
      onState: () => () => {},
      onMessage: () => () => {},
    } as unknown as HostLink
    const push = new WebPush({
      link,
      settings: () => DEFAULT_SETTINGS,
      onSettingsChanged: () => () => {},
      hostId: null,
    })
    const opened = vi.fn()
    push.onOpen(opened)
    push.start()

    const close = vi.fn()
    const waits: Promise<unknown>[] = []
    clickHandler!({
      notification: { data: shownOptions?.data, close },
      waitUntil: (promise: Promise<unknown>) => waits.push(promise),
    })
    await Promise.all(waits)

    expect(close).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledTimes(1)
    expect(opened).toHaveBeenCalledWith({
      kind: 'open-session',
      sessionId: 'sess-1',
      hostId: 'remote-host-2',
    })
  })

  it('falls back to the Notification constructor when no service worker is registered and catches Safari TypeError', async () => {
    vi.stubGlobal('navigator', {})
    const open = vi.fn()

    // When constructor throws (Safari on iPhone/iPad without SW), returns false instead of throwing.
    await expect(
      notifyAttention(permissionAttention, {
        notifications: throwingNotifications(),
        settings: () => DEFAULT_SETTINGS,
        inFront: () => false,
        open,
      }),
    ).resolves.toBe(false)

    // When constructor succeeds, wires onclick to close and open the target command.
    const { Ctor, instances } = fakeNotifications()
    await expect(
      notifyAttention(permissionAttention, {
        notifications: Ctor,
        settings: () => DEFAULT_SETTINGS,
        inFront: () => false,
        open,
      }),
    ).resolves.toBe(true)

    expect(instances).toHaveLength(1)
    expect(instances[0]?.options).toEqual({
      body: 'Allow running git status',
      tag: 'sess-1',
      silent: true,
    })
    instances[0]?.onclick?.call({} as Notification, {} as Event)
    expect(instances[0]?.close).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith({ kind: 'open-session', sessionId: 'sess-1' })
  })

  it('falls back to the Notification constructor when registration.showNotification rejects', async () => {
    const showNotification = vi.fn(async () => {
      throw new TypeError('No active service worker')
    })
    vi.stubGlobal('navigator', {
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ showNotification })),
      },
    })

    const { Ctor, instances } = fakeNotifications()
    await expect(
      notifyAttention(permissionAttention, {
        notifications: Ctor,
        settings: () => DEFAULT_SETTINGS,
        inFront: () => false,
        open: vi.fn(),
      }),
    ).resolves.toBe(true)
    expect(instances).toHaveLength(1)

    // And still returns false cleanly if both showNotification and the constructor throw.
    await expect(
      notifyAttention(permissionAttention, {
        notifications: throwingNotifications(),
        settings: () => DEFAULT_SETTINGS,
        inFront: () => false,
        open: vi.fn(),
      }),
    ).resolves.toBe(false)
  })
})
