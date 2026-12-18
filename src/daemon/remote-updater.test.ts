import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UpdateChannel, UpdateStatus } from '@shared/updates'
import type { SettingsSection } from '../main/settings-schema'
import { DaemonUpdater, detectContainerEnvironment, type DaemonBusyWork } from './remote-updater'
import { keyPair, releasesFetch, signedFiles } from './testing/releases'
import { daemonPackageFile, RELEASES_ENV } from './update'

const BASE = 'https://releases.test'
const cleanupDirs: string[] = []
const activeUpdaters: DaemonUpdater[] = []

afterEach(async () => {
  for (const updater of activeUpdaters.splice(0)) {
    updater.stop()
  }
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

async function makeInstalledBundle(version: string): Promise<string> {
  const root = await makeTempDir('kettu-daemon-updater-bundle-')
  const bundleDir = path.join(root, 'versions', version, 'daemon')
  await mkdir(bundleDir, { recursive: true })
  return bundleDir
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for condition')
}

describe('DaemonUpdater channel switching and staged artifact cleanup (#6411)', () => {
  it('broadcasts updates.changed and checks immediately on stable -> beta, and broadcasts without downgrading on beta -> stable', async () => {
    const bundleDir = await makeInstalledBundle('0.1.77')
    const tmpDir = await makeTempDir('kettu-daemon-updater-tmp-')
    let channel: UpdateChannel = 'stable'
    const changes: UpdateStatus[] = []
    const { fetch, requests } = releasesFetch({
      [BASE]: {
        latest: '0.1.77',
        betaLatest: '0.1.78',
        files: {},
      },
    })

    const updater = new DaemonUpdater({
      version: '0.1.77',
      bundleDir,
      service: true,
      env: { [RELEASES_ENV]: BASE },
      tmpDir,
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel }),
      fetch,
      busyWork: async () => ({ sessions: [], terminals: [] }),
      onChanged: (status) => changes.push(status),
    })
    activeUpdaters.push(updater)

    expect(updater.supported).toBe(true)
    expect(updater.getStatus().channel).toBe('stable')

    // Unrelated section or unchanged channel triggers neither broadcast nor check.
    updater.settingsChanged(new Set<SettingsSection>(['general']))
    updater.settingsChanged(new Set<SettingsSection>(['updates']))
    expect(changes).toHaveLength(0)
    expect(requests).toHaveLength(0)

    // Switching stable -> beta triggers an immediate background check and broadcasts channel: 'beta'.
    channel = 'beta'
    updater.settingsChanged(new Set<SettingsSection>(['updates']))

    expect(changes[0]).toMatchObject({
      channel: 'beta',
      state: { kind: 'checking', manual: true },
      phase: 'checking',
    })

    await waitFor(() => updater.getStatus().state.kind === 'available')
    expect(requests).toEqual([`${BASE}/beta/latest`])
    expect(updater.getStatus()).toMatchObject({
      channel: 'beta',
      state: { kind: 'available', version: '0.1.78', mode: 'install' },
      phase: 'available',
    })

    // Switching beta -> stable broadcasts updated channel immediately without running a downgrade check.
    const countBeforeStable = changes.length
    channel = 'stable'
    updater.settingsChanged(new Set<SettingsSection>(['updates']))

    expect(changes.length).toBe(countBeforeStable + 1)
    expect(changes.at(-1)?.channel).toBe('stable')
    expect(requests).toEqual([`${BASE}/beta/latest`])
  })

  it('queues a beta re-check when switching stable -> beta while a stable check is already in flight', async () => {
    const bundleDir = await makeInstalledBundle('0.1.77')
    const tmpDir = await makeTempDir('kettu-daemon-updater-tmp-')
    let channel: UpdateChannel = 'stable'
    const changes: UpdateStatus[] = []
    const requests: string[] = []
    let releaseStableCheck!: () => void
    const stableGate = new Promise<void>((resolve) => {
      releaseStableCheck = resolve
    })

    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input)
      requests.push(url)
      if (url === `${BASE}/latest`) {
        await stableGate
        return new Response(null, {
          status: 302,
          headers: { location: `${BASE}/tag/v0.1.77` },
        })
      }
      if (url === `${BASE}/beta/latest`) {
        return new Response(null, {
          status: 302,
          headers: { location: `${BASE}/tag/v0.1.79` },
        })
      }
      throw new TypeError(`Unexpected URL: ${url}`)
    }) as typeof fetch

    const updater = new DaemonUpdater({
      version: '0.1.77',
      bundleDir,
      service: true,
      env: { [RELEASES_ENV]: BASE },
      tmpDir,
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel }),
      fetch: mockFetch,
      busyWork: async () => ({ sessions: [], terminals: [] }),
      onChanged: (status) => changes.push(status),
    })
    activeUpdaters.push(updater)

    const stableCheck = updater.check()
    await waitFor(() => requests.includes(`${BASE}/latest`))

    // Switch channel to beta while the stable check is still waiting.
    channel = 'beta'
    updater.settingsChanged(new Set<SettingsSection>(['updates']))
    expect(changes.at(-1)?.channel).toBe('beta')

    releaseStableCheck()
    await stableCheck

    await waitFor(() => updater.getStatus().state.kind === 'available')
    expect(requests).toEqual([`${BASE}/latest`, `${BASE}/beta/latest`])
    expect(updater.getStatus()).toMatchObject({
      channel: 'beta',
      state: { kind: 'available', version: '0.1.79', mode: 'install' },
    })
  })

  it('transitions cleanly from ready to idle when a re-check finds no newer version and discards the staged package', async () => {
    const bundleDir = await makeInstalledBundle('0.1.77')
    const tmpDir = await makeTempDir('kettu-daemon-updater-tmp-')
    const key = keyPair()
    const pkgName = daemonPackageFile('linux', 'x64')
    const pkgBytes = Buffer.from('verified-beta-daemon-archive-payload')
    const pkgSha = createHash('sha256').update(pkgBytes).digest('hex')
    const checksums = `${pkgSha}  ${pkgName}\n`
    const betaVersion = '0.1.78'

    let channel: UpdateChannel = 'beta'
    let nowMs = 1_700_000_000_000
    const { fetch } = releasesFetch({
      [BASE]: {
        latest: '0.1.77',
        betaLatest: betaVersion,
        files: {
          ...signedFiles(
            betaVersion,
            {
              'install.sh': '#!/bin/sh\nexit 0\n',
              'kettu-daemon-sha256sums.txt': checksums,
            },
            key.privateKey,
          ),
          [`${betaVersion}/${pkgName}`]: pkgBytes,
        },
      },
    })

    const updater = new DaemonUpdater({
      version: '0.1.77',
      bundleDir,
      service: true,
      platform: 'linux',
      arch: 'x64',
      env: { [RELEASES_ENV]: BASE },
      tmpDir,
      keys: [key.raw],
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel }),
      fetch,
      busyWork: async () => ({
        sessions: [
          {
            sessionId: 'sess-1',
            agentId: 'codex',
            title: 'Active task',
            turnStartedAt: nowMs,
            background: null,
          },
        ],
        terminals: [],
      }),
      onChanged: () => {},
      now: () => nowMs,
    })
    activeUpdaters.push(updater)

    // Stage and verify the beta update, then cancel confirmation so it rests in ready/cancelled.
    updater.startRemoteDownload({ kind: 'remote', deviceId: 'dev-1', deviceName: 'Web' })
    await waitFor(() => updater.getStatus().phase === 'awaiting_confirmation')
    const requestId = updater.getStatus().confirmation!.requestId
    updater.confirm(requestId, 'cancel', { kind: 'remote', deviceId: 'dev-1', deviceName: 'Web' })

    expect(updater.getStatus()).toMatchObject({
      channel: 'beta',
      state: { kind: 'ready', version: betaVersion },
      phase: 'cancelled',
    })

    // Confirm a staged package directory actually exists under tmpDir before switching back.
    const stagedBefore = readdirSync(tmpDir).filter((name) =>
      name.startsWith('kettu-daemon-stage-'),
    )
    expect(stagedBefore).toHaveLength(1)
    const stagedDirPath = path.join(tmpDir, stagedBefore[0]!)
    expect(existsSync(stagedDirPath)).toBe(true)

    // Switch back to stable (whose latest equals current 0.1.77) and manually check.
    channel = 'stable'
    updater.settingsChanged(new Set<SettingsSection>(['updates']))
    nowMs += 5_000
    const status = await updater.check()

    expect(status).toMatchObject({
      channel: 'stable',
      state: { kind: 'idle', checkedAt: nowMs },
      phase: 'idle',
      outcome: null,
      progress: null,
    })
    await waitFor(() => !existsSync(stagedDirPath))
  })

  it('ignores channel changes when daemon self-update is unsupported', () => {
    const changes: UpdateStatus[] = []
    let channel: UpdateChannel = 'stable'
    const { fetch, requests } = releasesFetch({
      [BASE]: { latest: '0.1.77', betaLatest: '0.1.78-beta.1', files: {} },
    })

    const updater = new DaemonUpdater({
      version: '0.1.77',
      bundleDir: '/not/installed/daemon',
      service: false,
      env: { [RELEASES_ENV]: BASE },
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel }),
      fetch,
      busyWork: async () => ({ sessions: [], terminals: [] }),
      onChanged: (status) => changes.push(status),
    })
    activeUpdaters.push(updater)

    expect(updater.supported).toBe(false)
    channel = 'beta'
    updater.settingsChanged(new Set<SettingsSection>(['updates']))
    expect(changes).toHaveLength(0)
    expect(requests).toHaveLength(0)
  })
})

describe('DaemonUpdater Linux systemd cgroup background-process confirmation (#6719)', () => {
  it('enters awaiting_confirmation with now/cancel choices, rejects disallowed actions, and launches install on confirm(now)', async () => {
    const bundleDir = await makeInstalledBundle('0.1.77')
    const tmpDir = await makeTempDir('kettu-daemon-updater-cgroup-tmp-')
    const key = keyPair()
    const pkgName = daemonPackageFile('linux', 'x64')
    const pkgBytes = Buffer.from('verified-linux-daemon-0.1.80-payload')
    const pkgSha = createHash('sha256').update(pkgBytes).digest('hex')
    const checksums = `${pkgSha}  ${pkgName}\n`
    const targetVersion = '0.1.80'
    const runInstall = vi.fn(async () => ({}))
    const changes: UpdateStatus[] = []
    const initiator = { kind: 'remote' as const, deviceId: 'dev-mac-1', deviceName: 'Mac' }

    const { fetch } = releasesFetch({
      [BASE]: {
        latest: targetVersion,
        files: {
          ...signedFiles(
            targetVersion,
            {
              'install.sh': '#!/bin/sh\nexit 0\n',
              'kettu-daemon-sha256sums.txt': checksums,
            },
            key.privateKey,
          ),
          [`${targetVersion}/${pkgName}`]: pkgBytes,
        },
      },
    })

    const updater = new DaemonUpdater({
      version: '0.1.77',
      bundleDir,
      service: true,
      platform: 'linux',
      arch: 'x64',
      env: { [RELEASES_ENV]: BASE },
      tmpDir,
      keys: [key.raw],
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel: 'stable' }),
      fetch,
      busyWork: async () => ({
        sessions: [],
        terminals: [
          { id: 'cgroup:101', projectPath: '', title: 'ssh-agent', pid: 101, background: true },
          { id: 'cgroup:202', projectPath: '', title: 'java', pid: 202, background: true },
        ],
        systemdCgroupKill: true,
      }),
      runInstall,
      installFlushMs: 0,
      onChanged: (status) => changes.push(status),
    })
    activeUpdaters.push(updater)

    updater.startRemoteDownload(initiator)
    await waitFor(() => updater.getStatus().phase === 'awaiting_confirmation')

    const awaiting = updater.getStatus()
    expect(awaiting.confirmation).toMatchObject({
      version: targetVersion,
      initiator,
      choices: ['now', 'cancel'],
      busy: {
        sessions: 0,
        terminals: 2,
        backgroundTerminals: 2,
        systemdCgroupKill: true,
      },
    })
    const requestId = awaiting.confirmation!.requestId

    // Stale requestId and disallowed whenIdle must not clear awaiting_confirmation or launch install.
    const staleRes = updater.confirm('stale-req', 'now', initiator)
    expect(staleRes.phase).toBe('awaiting_confirmation')
    expect(staleRes.confirmation?.requestId).toBe(requestId)

    const disallowedRes = updater.confirm(requestId, 'whenIdle', initiator)
    expect(disallowedRes.phase).toBe('awaiting_confirmation')
    expect(disallowedRes.confirmation?.requestId).toBe(requestId)
    expect(runInstall).not.toHaveBeenCalled()

    // Confirming 'now' synchronously enters restarting, clears confirmation, and invokes runInstall.
    const confirmed = updater.confirm(requestId, 'now', initiator)
    expect(confirmed.phase).toBe('restarting')
    expect(confirmed.confirmation).toBeNull()
    expect(confirmed.requestId).toBe(requestId)
    expect(changes.at(-1)?.phase).toBe('restarting')

    await waitFor(() => runInstall.mock.calls.length === 1)
    expect(runInstall).toHaveBeenCalledWith(
      '#!/bin/sh\nexit 0\n',
      ['--version', targetVersion],
      expect.objectContaining({
        KETTU_CHECKSUMS: checksums,
        KETTU_PACKAGE_FILE: expect.stringContaining(pkgName),
      }),
    )
  })
})

describe('DaemonUpdater container/foreground capability classification (#6971)', () => {
  it('detects Linux container environments without flagging non-Linux, bare-metal, or WSL2 hosts', async () => {
    expect(
      await detectContainerEnvironment({ platform: 'darwin', env: { container: 'docker' } }),
    ).toBe(false)
    expect(
      await detectContainerEnvironment({
        platform: 'linux',
        env: { container: 'podman' },
        checkFile: async () => false,
        readCgroup: async () => null,
      }),
    ).toBe(true)
    expect(
      await detectContainerEnvironment({
        platform: 'linux',
        env: { KUBERNETES_SERVICE_HOST: '10.96.0.1' },
        checkFile: async () => false,
        readCgroup: async () => null,
      }),
    ).toBe(true)
    expect(
      await detectContainerEnvironment({
        platform: 'linux',
        env: {},
        checkFile: async (filePath) => filePath === '/.dockerenv',
        readCgroup: async () => null,
      }),
    ).toBe(true)
    expect(
      await detectContainerEnvironment({
        platform: 'linux',
        env: {},
        checkFile: async (filePath) => filePath === '/run/.containerenv',
        readCgroup: async () => null,
      }),
    ).toBe(true)
    expect(
      await detectContainerEnvironment({
        platform: 'linux',
        env: {},
        checkFile: async () => false,
        readCgroup: async () => '0::/system.slice/docker-abc123.scope\n',
      }),
    ).toBe(true)
    expect(
      await detectContainerEnvironment({
        platform: 'linux',
        env: {},
        checkFile: async () => false,
        readCgroup: async () => '0::/init.scope\n',
      }),
    ).toBe(false)
    expect(
      await detectContainerEnvironment({
        platform: 'linux',
        env: {},
        checkFile: async () => false,
        readCgroup: async () => '0::/\n',
      }),
    ).toBe(false)
  })

  it('classifies container, foreground, development, package_manager, and service daemons distinctly', async () => {
    const installedBundle = await makeInstalledBundle('0.1.80')
    const { fetch } = releasesFetch({ [BASE]: { latest: '0.1.83', files: {} } })
    const base = {
      version: '0.1.80',
      env: { [RELEASES_ENV]: BASE },
      releaseOptions: () => ({
        cloudEnabled: true,
        source: 'auto' as const,
        channel: 'stable' as const,
      }),
      fetch,
      busyWork: async () => ({ sessions: [], terminals: [] }),
      onChanged: () => {},
    }

    const containerUpdater = new DaemonUpdater({
      ...base,
      bundleDir: '/opt/kettu/daemon',
      service: false,
      container: true,
    })
    activeUpdaters.push(containerUpdater)
    expect(containerUpdater.supported).toBe(false)
    expect(containerUpdater.unavailableReason).toBe('container')
    expect(containerUpdater.getStatus().state).toEqual({ kind: 'off', reason: 'unsupported' })

    const containerInstalledUpdater = new DaemonUpdater({
      ...base,
      bundleDir: installedBundle,
      service: true,
      container: true,
    })
    activeUpdaters.push(containerInstalledUpdater)
    expect(containerInstalledUpdater.supported).toBe(false)
    expect(containerInstalledUpdater.unavailableReason).toBe('container')

    const foregroundUpdater = new DaemonUpdater({
      ...base,
      bundleDir: installedBundle,
      service: false,
      container: false,
    })
    activeUpdaters.push(foregroundUpdater)
    expect(foregroundUpdater.supported).toBe(false)
    expect(foregroundUpdater.unavailableReason).toBe('foreground')

    const devUpdater = new DaemonUpdater({
      ...base,
      bundleDir: '/repo/out/daemon',
      service: false,
      container: false,
    })
    activeUpdaters.push(devUpdater)
    expect(devUpdater.supported).toBe(false)
    expect(devUpdater.unavailableReason).toBe('development')
    expect(devUpdater.getStatus().state).toEqual({ kind: 'off', reason: 'development' })

    const pkgUpdater = new DaemonUpdater({
      ...base,
      bundleDir: '/opt/kettu/daemon',
      service: false,
      container: false,
    })
    activeUpdaters.push(pkgUpdater)
    expect(pkgUpdater.supported).toBe(false)
    expect(pkgUpdater.unavailableReason).toBe('package_manager')

    const serviceUpdater = new DaemonUpdater({
      ...base,
      bundleDir: installedBundle,
      service: true,
      container: false,
    })
    activeUpdaters.push(serviceUpdater)
    expect(serviceUpdater.supported).toBe(true)
    expect(serviceUpdater.unavailableReason).toBeNull()
  })
})

describe('DaemonUpdater awaiting_confirmation live re-evaluation and expiry (#6830)', () => {
  async function makeStagedFixture(options: {
    busyWork: () => Promise<DaemonBusyWork>
    isInitiatorOnline?: (deviceId: string) => boolean
    now?: () => number
    confirmationPollMs?: number
    confirmationTimeoutMs?: number
    initiatorOfflineGraceMs?: number
    runInstall?: ReturnType<typeof vi.fn>
  }) {
    const bundleDir = await makeInstalledBundle('0.1.80')
    const tmpDir = await makeTempDir('kettu-daemon-updater-6830-')
    const key = keyPair()
    const pkgName = daemonPackageFile('linux', 'x64')
    const pkgBytes = Buffer.from('verified-linux-daemon-0.1.83-payload')
    const pkgSha = createHash('sha256').update(pkgBytes).digest('hex')
    const checksums = `${pkgSha}  ${pkgName}\n`
    const targetVersion = '0.1.83'
    const runInstall = options.runInstall ?? vi.fn(async () => ({}))
    const changes: UpdateStatus[] = []
    const { fetch } = releasesFetch({
      [BASE]: {
        latest: targetVersion,
        files: {
          ...signedFiles(
            targetVersion,
            {
              'install.sh': '#!/bin/sh\nexit 0\n',
              'kettu-daemon-sha256sums.txt': checksums,
            },
            key.privateKey,
          ),
          [`${targetVersion}/${pkgName}`]: pkgBytes,
        },
      },
    })
    const updater = new DaemonUpdater({
      version: '0.1.80',
      bundleDir,
      service: true,
      platform: 'linux',
      arch: 'x64',
      env: { [RELEASES_ENV]: BASE },
      tmpDir,
      keys: [key.raw],
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel: 'stable' }),
      fetch,
      busyWork: options.busyWork,
      isInitiatorOnline: options.isInitiatorOnline,
      now: options.now,
      confirmationPollMs: options.confirmationPollMs ?? 60_000,
      confirmationTimeoutMs: options.confirmationTimeoutMs,
      initiatorOfflineGraceMs: options.initiatorOfflineGraceMs,
      runInstall: runInstall as never,
      installFlushMs: 0,
      onChanged: (status) => changes.push(status),
    })
    activeUpdaters.push(updater)
    return { updater, runInstall, changes, targetVersion }
  }

  it('updates confirmation.busy in place on busy changes, clears to ready once idle, and lets another device install', async () => {
    const nowMs = 1_700_000_000_000
    let currentWork: DaemonBusyWork = {
      sessions: [
        {
          sessionId: 'sess-1',
          agentId: 'codex',
          title: 'First task',
          turnStartedAt: nowMs,
          background: null,
        },
        {
          sessionId: 'sess-2',
          agentId: 'codex',
          title: 'Second task',
          turnStartedAt: nowMs,
          background: null,
        },
      ],
      terminals: [{ id: 'term-1', projectPath: '/srv/app', title: 'sleep 10', pid: 100 }],
    }
    const { updater, runInstall, targetVersion } = await makeStagedFixture({
      busyWork: async () => currentWork,
      now: () => nowMs,
    })

    const deviceA = { kind: 'remote' as const, deviceId: 'dev-a', deviceName: 'Mac A' }
    const deviceB = { kind: 'remote' as const, deviceId: 'dev-b', deviceName: 'Mac B' }

    updater.startRemoteDownload(deviceA)
    await waitFor(() => updater.getStatus().phase === 'awaiting_confirmation')
    const initial = updater.getStatus().confirmation!
    expect(initial.busy.sessions).toBe(2)
    expect(initial.busy.terminals).toBe(1)
    expect(initial.choices).toEqual(['now', 'whenIdle', 'cancel'])

    // One session finishes: busy snapshot updates in place while preserving requestId/requestedAt.
    currentWork = {
      sessions: [currentWork.sessions[0]!],
      terminals: currentWork.terminals,
    }
    updater.notifyBusyChanged()
    await waitFor(() => updater.getStatus().confirmation?.busy.sessions === 1)
    expect(updater.getStatus().confirmation?.requestId).toBe(initial.requestId)
    expect(updater.getStatus().confirmation?.requestedAt).toBe(initial.requestedAt)

    // Only a background terminal remains: choices narrow in place without replacing requestId.
    currentWork = {
      sessions: [],
      terminals: [
        { id: 'bg-1', projectPath: '/srv/app', title: 'worker', pid: 200, background: true },
      ],
    }
    updater.notifyBusyChanged()
    await waitFor(
      () =>
        updater.getStatus().confirmation?.busy.sessions === 0 &&
        updater.getStatus().confirmation?.busy.backgroundTerminals === 1,
    )
    expect(updater.getStatus().confirmation?.requestId).toBe(initial.requestId)
    expect(updater.getStatus().confirmation?.choices).toEqual(['now', 'cancel'])

    // All sessions and terminals finish: awaiting_confirmation clears cleanly back to ready.
    currentWork = { sessions: [], terminals: [] }
    updater.notifyBusyChanged()
    await waitFor(() => updater.getStatus().phase === 'ready')
    expect(updater.getStatus()).toMatchObject({
      phase: 'ready',
      state: { kind: 'ready', version: targetVersion },
      confirmation: null,
      initiator: null,
    })
    expect(runInstall).not.toHaveBeenCalled()

    // Another paired device can now trigger installation immediately without re-downloading.
    const started = updater.startRemoteDownload(deviceB)
    expect(started.phase).toBe('accepted')
    await waitFor(() => runInstall.mock.calls.length === 1)
    expect(updater.getStatus().phase).toBe('restarting')
  })

  it('expires unanswered confirmations after confirmationTimeoutMs and after initiator offline grace', async () => {
    let nowMs = 1_700_000_000_000
    let deviceAOnline = true
    const busyWork: DaemonBusyWork = {
      sessions: [
        {
          sessionId: 'sess-1',
          agentId: 'codex',
          title: 'Long task',
          turnStartedAt: nowMs,
          background: null,
        },
      ],
      terminals: [],
    }
    const { updater, targetVersion } = await makeStagedFixture({
      busyWork: async () => busyWork,
      isInitiatorOnline: (id) => (id === 'dev-a' ? deviceAOnline : true),
      now: () => nowMs,
      confirmationTimeoutMs: 120_000,
      initiatorOfflineGraceMs: 30_000,
    })

    const deviceA = { kind: 'remote' as const, deviceId: 'dev-a', deviceName: 'Mac A' }
    const deviceB = { kind: 'remote' as const, deviceId: 'dev-b', deviceName: 'Mac B' }

    // 1. Offline initiator clears after grace period.
    updater.startRemoteDownload(deviceA)
    await waitFor(() => updater.getStatus().phase === 'awaiting_confirmation')
    deviceAOnline = false
    updater.notifyRemoteChanged()
    nowMs += 20_000
    await updater.refreshConfirmation()
    expect(updater.getStatus().phase).toBe('awaiting_confirmation')
    nowMs += 15_000
    await updater.refreshConfirmation()
    expect(updater.getStatus()).toMatchObject({
      phase: 'ready',
      state: { kind: 'ready', version: targetVersion },
      confirmation: null,
    })

    // 2. Device B can now take over, and hard TTL also clears if unanswered.
    updater.restart(deviceB)
    await waitFor(
      () =>
        updater.getStatus().phase === 'awaiting_confirmation' &&
        updater.getStatus().confirmation?.initiator.deviceId === 'dev-b',
    )
    nowMs += 120_000
    await updater.refreshConfirmation()
    expect(updater.getStatus()).toMatchObject({
      phase: 'ready',
      confirmation: null,
    })
  })

  it('preserves awaiting_confirmation when busyWork throws transiently', async () => {
    let shouldFail = false
    const { updater } = await makeStagedFixture({
      busyWork: async () => {
        if (shouldFail) throw new Error('temporary ipc timeout')
        return {
          sessions: [
            {
              sessionId: 'sess-1',
              agentId: 'codex',
              title: 'Task',
              turnStartedAt: 1_700_000_000_000,
              background: null,
            },
          ],
          terminals: [],
        }
      },
    })

    updater.startRemoteDownload({ kind: 'remote', deviceId: 'dev-a', deviceName: 'Mac A' })
    await waitFor(() => updater.getStatus().phase === 'awaiting_confirmation')
    shouldFail = true
    const refreshed = await updater.refreshConfirmation()
    expect(refreshed.phase).toBe('awaiting_confirmation')
    expect(refreshed.confirmation?.busy.sessions).toBe(1)
  })
})
