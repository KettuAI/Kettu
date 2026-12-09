import { describe, expect, it, vi } from 'vitest'
import type { BusySession, BusyTerminal } from '@shared/host-control'
import type { UpdateInitiator, UpdateStatus } from '@shared/updates'
import { DaemonUpdater, type DaemonBusyWork, type DaemonUpdaterDeps } from './remote-updater'
import { CHECKSUMS, INSTALL_SCRIPT } from './signed-release'
import { keyPair, releasesFetch, signedFiles, type TestPlace } from './testing/releases'
import { CHECKSUMS_ENV, DOWNLOADS, RELEASES } from './update'

const release = keyPair()
const SCRIPT = '#!/bin/sh\necho upgrading\n'
const SUMS = `${'a'.repeat(64)}  kettu-daemon-linux-x64.tar.gz\n`

const REMOTE_INITIATOR: UpdateInitiator = {
  kind: 'remote',
  deviceId: 'dev_0123456789abcdef',
  deviceName: 'MacBook Pro',
}

const signed = (version = '0.2.0') =>
  signedFiles(version, { [INSTALL_SCRIPT]: SCRIPT, [CHECKSUMS]: SUMS }, release.privateKey)

const place = (files: Record<string, string>, latest = '0.2.0'): TestPlace => ({ latest, files })

function busySession(id = 's1'): BusySession {
  return {
    sessionId: id,
    agentId: 'claude-code',
    title: 'Active work',
    turnStartedAt: 1000,
    background: null,
  }
}

function makeUpdater(
  places: Record<string, TestPlace>,
  overrides: Partial<DaemonUpdaterDeps> = {},
) {
  const { fetch } = releasesFetch(places)
  const statuses: UpdateStatus[] = []
  const installs: { script: string; args: string[]; env: Record<string, string> }[] = []
  let busy: DaemonBusyWork = { sessions: [], terminals: [] }
  const updater = new DaemonUpdater({
    version: '0.1.0',
    bundleDir: '/home/me/.local/share/kettu/versions/0.1.0/daemon',
    service: true,
    env: {},
    platform: 'linux',
    arch: 'x64',
    releaseOptions: () => ({ cloudEnabled: true, source: 'auto' }),
    fetch,
    keys: [release.raw],
    busyWork: async () => busy,
    runInstall: async (script, args, env) => {
      installs.push({ script, args, env })
    },
    onChanged: (status) => statuses.push(status),
    installFlushMs: 0,
    idlePollMs: 10,
    ...overrides,
  })
  return {
    updater,
    statuses,
    installs,
    setBusy: (next: DaemonBusyWork) => {
      busy = next
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('DaemonUpdater', () => {
  it('marks non-service or non-installed daemons as unsupported/off', () => {
    const dev = makeUpdater({}, { bundleDir: '/repo/out/daemon', service: true })
    expect(dev.updater.supported).toBe(false)
    expect(dev.updater.getStatus().state).toEqual({ kind: 'off', reason: 'development' })

    const fg = makeUpdater({}, { service: false })
    expect(fg.updater.supported).toBe(false)
    expect(fg.updater.getStatus().state).toEqual({ kind: 'off', reason: 'unsupported' })
  })

  it('checks for updates and reports available or up-to-date status', async () => {
    const t = makeUpdater({ [DOWNLOADS]: place(signed('0.2.0'), '0.2.0') })
    const available = await t.updater.check()
    expect(available.state).toEqual({ kind: 'available', version: '0.2.0', mode: 'install' })
    expect(available.phase).toBe('available')

    const same = makeUpdater({ [DOWNLOADS]: place(signed('0.1.0'), '0.1.0') })
    const idle = await same.updater.check()
    expect(idle.state.kind).toBe('idle')
    expect(idle.phase).toBe('idle')
  })

  it('verifies signatures and runs install immediately when the daemon is idle', async () => {
    const t = makeUpdater({ [DOWNLOADS]: place(signed('0.2.0'), '0.2.0') })
    const accepted = t.updater.startRemoteDownload(REMOTE_INITIATOR)
    expect(accepted.phase).toBe('accepted')

    await waitFor(() => t.installs.length === 1)
    expect(t.updater.getStatus().phase).toBe('restarting')
    expect(t.installs[0]).toEqual({
      script: SCRIPT,
      args: ['--version', '0.2.0'],
      env: { [CHECKSUMS_ENV]: SUMS },
    })
  })

  it('pauses for confirmation when sessions are running and upgrades once idle under whenIdle', async () => {
    const t = makeUpdater({ [DOWNLOADS]: place(signed('0.2.0'), '0.2.0') })
    t.setBusy({ sessions: [busySession('s1')], terminals: [] })

    t.updater.startRemoteDownload(REMOTE_INITIATOR)
    await waitFor(() => t.updater.getStatus().phase === 'awaiting_confirmation')

    const status = t.updater.getStatus()
    expect(status.confirmation?.busy).toEqual({
      sessions: 1,
      waitableSessions: 1,
      terminals: 0,
      unsavedFiles: 0,
    })
    expect(status.confirmation?.choices).toEqual(['now', 'whenIdle', 'cancel'])
    expect(t.installs).toHaveLength(0)

    const waiting = t.updater.confirm(status.confirmation!.requestId, 'whenIdle', REMOTE_INITIATOR)
    expect(waiting.phase).toBe('waiting_for_idle')
    expect(waiting.restartWhenIdle).toEqual({ sessions: 1 })

    // Clearing busy work lets two consecutive idle polls trigger the install script.
    t.setBusy({ sessions: [], terminals: [] })
    await waitFor(() => t.installs.length === 1)
    expect(t.updater.getStatus().phase).toBe('restarting')
    t.updater.stop()
  })

  it('supports immediate restart and cancellation during confirmation', async () => {
    const t = makeUpdater({ [DOWNLOADS]: place(signed('0.2.0'), '0.2.0') })
    const term: BusyTerminal = { id: 't1', projectPath: '/proj', title: 'npm test' }
    t.setBusy({ sessions: [], terminals: [term] })

    t.updater.startRemoteDownload(REMOTE_INITIATOR)
    await waitFor(() => t.updater.getStatus().phase === 'awaiting_confirmation')
    const req1 = t.updater.getStatus().confirmation!.requestId

    const cancelled = t.updater.confirm(req1, 'cancel', REMOTE_INITIATOR)
    expect(cancelled.phase).toBe('cancelled')
    expect(cancelled.state).toEqual({ kind: 'ready', version: '0.2.0' })
    expect(cancelled.outcome?.code).toBe('user_cancelled')

    // Calling restart reuses the already verified release without re-downloading, with a fresh requestId.
    t.updater.restart(REMOTE_INITIATOR)
    await waitFor(() => t.updater.getStatus().phase === 'awaiting_confirmation')
    const req2 = t.updater.getStatus().confirmation!.requestId
    expect(req2).not.toBe(req1)
    t.updater.confirm(req2, 'now', REMOTE_INITIATOR)
    await waitFor(() => t.installs.length === 1)
    expect(t.updater.getStatus().phase).toBe('restarting')
  })

  it('fails cleanly when release signatures are missing or invalid', async () => {
    const t = makeUpdater({ [DOWNLOADS]: place({}), [RELEASES]: place({}) })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    t.updater.startRemoteDownload(REMOTE_INITIATOR)
    await waitFor(() => t.updater.getStatus().phase === 'failed')
    expect(t.updater.getStatus().outcome?.code).toBe('download_failed')
    expect(t.installs).toHaveLength(0)
    warnSpy.mockRestore()
  })

  it('检测到服务 cgroup 后台进程时暂停确认、附带摘要与 systemdCgroupKill 警示且不提供 whenIdle', async () => {
    const t = makeUpdater({ [DOWNLOADS]: place(signed('0.2.0'), '0.2.0') })
    const bgTerm: BusyTerminal = {
      id: 'cgroup:7777',
      projectPath: '',
      title: 'sleep 7777',
      pid: 7777,
      background: true,
    }
    t.setBusy({ sessions: [], terminals: [bgTerm], systemdCgroupKill: true })

    t.updater.startRemoteDownload(REMOTE_INITIATOR)
    await waitFor(() => t.updater.getStatus().phase === 'awaiting_confirmation')

    const status = t.updater.getStatus()
    expect(status.confirmation?.busy).toEqual({
      sessions: 0,
      waitableSessions: 0,
      terminals: 1,
      backgroundTerminals: 1,
      terminalDetails: [{ title: 'sleep 7777', pid: 7777, background: true }],
      systemdCgroupKill: true,
      unsavedFiles: 0,
    })
    expect(status.confirmation?.choices).toEqual(['now', 'cancel'])
    expect(t.installs).toHaveLength(0)

    await expect(t.updater.runningWork()).resolves.toEqual({
      sessions: [],
      terminals: [bgTerm],
      systemdCgroupKill: true,
    })
  })
})
