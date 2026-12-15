import { describe, expect, it, vi } from 'vitest'
import type { MainToRemoteHost } from '@shared/host-control'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  MessageChannelMain: class {},
  app: { isPackaged: false, getPath: () => '/tmp', getAppPath: () => '/app' },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  session: { defaultSession: {} },
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false },
}))

vi.mock('../remote-host/index?modulePath', () => ({
  default: '/fake/remote-host.js',
}))

const { RemoteHost } = await import('./remote-host')

describe('RemoteHost liveActivity lifecycle', () => {
  it('clears cached liveActivity on setEnabled(false) and drops late updates while disabled', () => {
    const posted: MainToRemoteHost[] = []
    const host = new RemoteHost({
      userDataPath: '/tmp/kettu-test',
      appVersion: '0.1.64',
      relayUrl: 'https://relay.kettu.test',
      pushUrl: 'https://push.kettu.test',
      identity: vi.fn(),
      relayIdentity: vi.fn(),
      deviceKey: vi.fn(),
      devicePlatform: vi.fn(),
      hostsKnown: vi.fn(async () => false),
      hostName: () => 'Test Host',
      devices: vi.fn(),
      direct: () => ({ enabled: false, mode: 'lan', port: 0 }) as never,
      terminal: () => true,
      relay: () => ({ enabled: false }) as never,
      discoverable: () => false,
      openPort: () => null,
      openTerminalPort: () => null,
    } as never)

    const internal = host as unknown as {
      enabled: boolean
      host: { post(message: MainToRemoteHost): void } | null
      liveActivity: unknown
      reconcile: () => Promise<void>
      initMessage: () => MainToRemoteHost
    }
    internal.host = { post: (message) => posted.push(message) }
    internal.reconcile = () => Promise.resolve()

    const activity = {
      updatedAt: 1_000,
      running: 1,
      waiting: 0,
      unread: 0,
      runningSessions: [],
      recentFinished: [],
      recentErrors: [],
      limits: [],
    } as unknown as Extract<MainToRemoteHost, { type: 'remote-host:live-activity' }>['activity']

    // While enabled, liveActivity is cached, forwarded, and included in initMessage.
    void host.setEnabled(true)
    host.setLiveActivity(activity)
    expect(internal.liveActivity).toBe(activity)
    expect(posted).toEqual([{ type: 'remote-host:live-activity', activity }])
    const initWhileOn = internal.initMessage()
    expect(initWhileOn.type === 'remote-host:init' && initWhileOn.liveActivity).toEqual(activity)

    // Disabling clears cached liveActivity and ignores any late in-flight update.
    posted.length = 0
    void host.setEnabled(false)
    expect(internal.liveActivity).toBeNull()
    host.setLiveActivity(activity)
    expect(internal.liveActivity).toBeNull()
    expect(posted).toEqual([])

    // Re-enabling starts without any stale liveActivity until AgentHost pushes a fresh snapshot.
    void host.setEnabled(true)
    const initAfterReEnable = internal.initMessage()
    expect(
      initAfterReEnable.type === 'remote-host:init' && initAfterReEnable.liveActivity,
    ).toBeUndefined()
  })
})
