import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isUpdateSkipped, type UpdateChannel, type UpdateStatus } from '@shared/updates'
import type { SettingsSection } from '../main/settings-schema'
import {
  DaemonUpdater,
  DOCKER_IMAGE_ENV,
  runsFromDockerImage,
  type DaemonBusyWork,
} from './remote-updater'
import { collectDaemonBusyWork } from './daemon'
import { keyPair, releasesFetch, signedFiles } from './testing/releases'
import { daemonPackageFile, DOWNLOADS, RELEASES, RELEASES_ENV } from './update'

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

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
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

    // Switching beta -> stable broadcasts updated channel immediately, clears the uninstalled
    // beta update, and does not run a downgrade check.
    const countBeforeStable = changes.length
    channel = 'stable'
    updater.settingsChanged(new Set<SettingsSection>(['updates']))

    expect(changes.length).toBe(countBeforeStable + 1)
    expect(changes.at(-1)).toMatchObject({
      channel: 'stable',
      state: { kind: 'idle', checkedAt: null },
      phase: 'idle',
    })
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

    // Switch back to stable: staged beta package and ready state are discarded immediately.
    channel = 'stable'
    updater.settingsChanged(new Set<SettingsSection>(['updates']))
    expect(updater.getStatus()).toMatchObject({
      channel: 'stable',
      state: { kind: 'idle', checkedAt: null },
      phase: 'idle',
      outcome: null,
      progress: null,
    })
    await waitFor(() => !existsSync(stagedDirPath))

    // A subsequent manual check on stable confirms up to date cleanly.
    nowMs += 5_000
    const status = await updater.check()

    expect(status).toMatchObject({
      channel: 'stable',
      state: { kind: 'idle', checkedAt: nowMs },
      phase: 'idle',
      outcome: null,
      progress: null,
    })
  })

  it('keeps the version it was told to skip, and marks only that one as skipped', async () => {
    const bundleDir = await makeInstalledBundle('0.1.77')
    const key = keyPair()
    const { fetch } = releasesFetch({
      [BASE]: { latest: '0.1.78', files: signedFiles('0.1.78', {}, key.privateKey) },
    })
    const saveSkipped = vi.fn()
    const make = (skipped: string | null): DaemonUpdater => {
      const updater = new DaemonUpdater({
        version: '0.1.77',
        bundleDir,
        service: true,
        platform: 'linux',
        arch: 'x64',
        env: { [RELEASES_ENV]: BASE },
        keys: [key.raw],
        releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel: 'stable' }),
        fetch,
        busyWork: async () => ({ sessions: [], terminals: [] }),
        onChanged: () => {},
        skipped,
        saveSkipped,
      })
      activeUpdaters.push(updater)
      return updater
    }

    const updater = make(null)
    const found = await updater.check()
    expect(found.state).toMatchObject({ kind: 'available', version: '0.1.78' })
    expect(isUpdateSkipped(updater.skip('0.1.78'), '0.1.78')).toBe(true)
    expect(saveSkipped).toHaveBeenLastCalledWith('0.1.78')
    expect(updater.skip(null).skipped).toBeNull()
    expect(saveSkipped).toHaveBeenLastCalledWith(null)

    // After a restart it still skips that version, and no other.
    expect(isUpdateSkipped(await make('0.1.78').check(), '0.1.78')).toBe(true)
    expect(isUpdateSkipped(await make('0.1.79').check(), '0.1.78')).toBe(false)
  })

  it('drops stale in-flight beta check results when switching beta -> stable mid-check (#7384)', async () => {
    const bundleDir = await makeInstalledBundle('0.1.85')
    const tmpDir = await makeTempDir('kettu-daemon-updater-inflight-beta-')
    let channel: UpdateChannel = 'beta'
    let releaseBetaCheck!: () => void
    const betaGate = new Promise<void>((resolve) => {
      releaseBetaCheck = resolve
    })
    const requests: string[] = []

    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input)
      requests.push(url)
      if (url === `${BASE}/beta/latest`) {
        await betaGate
        return new Response(null, {
          status: 302,
          headers: { location: `${BASE}/tag/v0.1.86` },
        })
      }
      if (url === `${BASE}/latest`) {
        return new Response(null, {
          status: 302,
          headers: { location: `${BASE}/tag/v0.1.85` },
        })
      }
      throw new TypeError(`Unexpected URL: ${url}`)
    }) as typeof fetch

    const updater = new DaemonUpdater({
      version: '0.1.85',
      bundleDir,
      service: true,
      env: { [RELEASES_ENV]: BASE },
      tmpDir,
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel }),
      fetch: mockFetch,
      busyWork: async () => ({ sessions: [], terminals: [] }),
      onChanged: () => {},
    })
    activeUpdaters.push(updater)

    const inFlightBeta = updater.check()
    await waitFor(() => requests.includes(`${BASE}/beta/latest`))

    // Switch back to stable before the beta check resolves.
    channel = 'stable'
    updater.settingsChanged(new Set<SettingsSection>(['updates']))
    expect(updater.getStatus()).toMatchObject({
      channel: 'stable',
      state: { kind: 'idle', checkedAt: null },
      phase: 'idle',
    })

    // The stale beta check response must not overwrite the stable idle status.
    releaseBetaCheck()
    await inFlightBeta
    expect(updater.getStatus()).toMatchObject({
      channel: 'stable',
      state: { kind: 'idle', checkedAt: null },
      phase: 'idle',
    })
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

describe('DaemonUpdater stable -> beta in-flight cancellation and rapid channel switches (#8089)', () => {
  const initiator = { kind: 'remote' as const, deviceId: 'dev-mac-8089', deviceName: 'Mac' }

  function waitForAbort(signal: AbortSignal | null | undefined): Promise<never> {
    return new Promise<never>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('Aborted'))
        return
      }
      signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('Aborted')), {
        once: true,
      })
    })
  }

  async function makeDualChannelFixture(options: {
    initialChannel?: UpdateChannel
    stableVersion?: string
    betaVersion?: string
    interceptFetch?: (
      url: string,
      init: RequestInit | undefined,
      delegate: typeof fetch,
    ) => Promise<Response>
    runInstall?: ReturnType<typeof vi.fn>
    busyWork?: () => Promise<DaemonBusyWork>
  }) {
    const stableVersion = options.stableVersion ?? '0.1.86'
    const betaVersion = options.betaVersion ?? '0.1.87'
    const bundleDir = await makeInstalledBundle('0.1.85')
    const tmpDir = await makeTempDir('kettu-daemon-updater-8089-')
    const key = keyPair()
    const pkgName = daemonPackageFile('linux', 'x64')
    const stableBytes = Buffer.from('verified-stable-0.1.86-daemon-archive-payload')
    const stableSha = createHash('sha256').update(stableBytes).digest('hex')
    const stableChecksums = `${stableSha}  ${pkgName}\n`
    const betaBytes = Buffer.from('verified-beta-0.1.87-daemon-archive-payload')
    const betaSha = createHash('sha256').update(betaBytes).digest('hex')
    const betaChecksums = `${betaSha}  ${pkgName}\n`

    let channel: UpdateChannel = options.initialChannel ?? 'stable'
    const changes: UpdateStatus[] = []
    const runInstall = options.runInstall ?? vi.fn(async () => ({}))
    const base = releasesFetch({
      [BASE]: {
        latest: stableVersion,
        betaLatest: betaVersion,
        files: {
          ...signedFiles(
            stableVersion,
            {
              'install.sh': `#!/bin/sh\necho ${stableVersion}\n`,
              'kettu-daemon-sha256sums.txt': stableChecksums,
            },
            key.privateKey,
          ),
          [`${stableVersion}/${pkgName}`]: stableBytes,
          ...signedFiles(
            betaVersion,
            {
              'install.sh': `#!/bin/sh\necho ${betaVersion}\n`,
              'kettu-daemon-sha256sums.txt': betaChecksums,
            },
            key.privateKey,
          ),
          [`${betaVersion}/${pkgName}`]: betaBytes,
        },
      },
    })

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (options.interceptFetch) {
        return options.interceptFetch(url, init, base.fetch)
      }
      return base.fetch(input, init)
    }) as typeof fetch

    const updater = new DaemonUpdater({
      version: '0.1.85',
      bundleDir,
      service: true,
      platform: 'linux',
      arch: 'x64',
      env: { [RELEASES_ENV]: BASE },
      tmpDir,
      keys: [key.raw],
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel }),
      fetch: fetchImpl,
      busyWork: options.busyWork ?? (async () => ({ sessions: [], terminals: [] })),
      runInstall: runInstall as never,
      installFlushMs: 0,
      onChanged: (status) => changes.push(status),
    })
    activeUpdaters.push(updater)

    return {
      updater,
      tmpDir,
      pkgName,
      stableVersion,
      betaVersion,
      stableBytes,
      betaBytes,
      requests: base.requests,
      changes,
      runInstall,
      setChannel: (next: UpdateChannel) => {
        channel = next
      },
    }
  }

  it('aborts an in-flight stable check on stable -> beta and immediately checks beta', async () => {
    let stableSignal: AbortSignal | null | undefined
    const seenUrls: string[] = []

    const fixture = await makeDualChannelFixture({
      interceptFetch: async (url, init, delegate) => {
        seenUrls.push(url)
        if (url === `${BASE}/latest`) {
          stableSignal = init?.signal
          // Never resolves on its own; only completes if the updater aborts it.
          return waitForAbort(init?.signal)
        }
        return delegate(url, init)
      },
    })

    const stableCheck = fixture.updater.check()
    await waitFor(() => seenUrls.includes(`${BASE}/latest`))
    expect(fixture.updater.getStatus().phase).toBe('checking')

    fixture.setChannel('beta')
    fixture.updater.settingsChanged(new Set<SettingsSection>(['updates']))

    expect(stableSignal?.aborted).toBe(true)
    await stableCheck

    await waitFor(() => fixture.updater.getStatus().phase === 'available')
    expect(fixture.updater.getStatus()).toMatchObject({
      channel: 'beta',
      phase: 'available',
      state: { kind: 'available', version: fixture.betaVersion, mode: 'install' },
      requestId: null,
      initiator: null,
    })

    // Manual update actions work afterward on the beta channel.
    const started = fixture.updater.startRemoteDownload(initiator)
    expect(started.phase).toBe('accepted')
    await waitFor(() => fixture.runInstall.mock.calls.length === 1)
    expect(fixture.runInstall).toHaveBeenCalledWith(
      expect.stringContaining(fixture.betaVersion),
      ['--version', fixture.betaVersion],
      expect.any(Object),
    )
  })

  it('aborts an in-flight stable release lookup during accepted on stable -> beta and lets manual actions proceed', async () => {
    let metadataSignal: AbortSignal | null | undefined
    let metadataFetchStarted = false

    const fixture = await makeDualChannelFixture({
      interceptFetch: async (url, init, delegate) => {
        if (url === `${BASE}/download/v0.1.86/install.sh`) {
          metadataFetchStarted = true
          metadataSignal = init?.signal
          return waitForAbort(init?.signal)
        }
        return delegate(url, init)
      },
    })

    await fixture.updater.check()
    expect(fixture.updater.getStatus()).toMatchObject({
      channel: 'stable',
      phase: 'available',
      state: { kind: 'available', version: fixture.stableVersion, mode: 'install' },
    })

    const accepted = fixture.updater.startRemoteDownload(initiator)
    expect(accepted.phase).toBe('accepted')
    await waitFor(() => metadataFetchStarted)
    expect(fixture.updater.getStatus().phase).toBe('accepted')

    fixture.setChannel('beta')
    fixture.updater.settingsChanged(new Set<SettingsSection>(['updates']))

    expect(metadataSignal?.aborted).toBe(true)
    expect(fixture.updater.getStatus()).toMatchObject({
      channel: 'beta',
      phase: 'checking',
      state: { kind: 'checking', manual: true },
      requestId: null,
      initiator: null,
      progress: null,
    })

    await waitFor(() => fixture.updater.getStatus().phase === 'available')
    expect(fixture.updater.getStatus()).toMatchObject({
      channel: 'beta',
      phase: 'available',
      state: { kind: 'available', version: fixture.betaVersion, mode: 'install' },
    })
    expect(
      readdirSync(fixture.tmpDir).filter((name) => name.startsWith('kettu-daemon-stage-')),
    ).toHaveLength(0)

    // Subsequent check() and restart() are no longer blocked by a stale accepted phase.
    const checked = await fixture.updater.check()
    expect(checked).toMatchObject({
      channel: 'beta',
      phase: 'available',
      state: { kind: 'available', version: fixture.betaVersion, mode: 'install' },
    })
    const restarted = fixture.updater.restart(initiator)
    expect(restarted.phase).toBe('accepted')
    await waitFor(() => fixture.runInstall.mock.calls.length === 1)
    expect(fixture.runInstall).toHaveBeenCalledWith(
      expect.stringContaining(fixture.betaVersion),
      ['--version', fixture.betaVersion],
      expect.any(Object),
    )
  })

  it('aborts an in-flight stable package stream during downloading on stable -> beta, cleans up temp artifacts, and unblocks manual updates', async () => {
    let downloadSignal: AbortSignal | null | undefined
    let streamCancelled = false
    let firstChunkSent = false
    const stablePkgUrl = `${BASE}/download/v0.1.86/${daemonPackageFile('linux', 'x64')}`

    const fixture = await makeDualChannelFixture({
      interceptFetch: async (url, init, delegate) => {
        if (url === stablePkgUrl) {
          downloadSignal = init?.signal
          const firstHalf = Buffer.from('verified-stable-0.1.86-')
          const totalLen = Buffer.from('verified-stable-0.1.86-daemon-archive-payload').byteLength
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(firstHalf)
              firstChunkSent = true
            },
            cancel() {
              streamCancelled = true
            },
          })
          return new Response(stream, {
            status: 200,
            headers: { 'content-length': String(totalLen) },
          })
        }
        return delegate(url, init)
      },
    })

    await fixture.updater.check()
    fixture.updater.startRemoteDownload(initiator)
    await waitFor(() => firstChunkSent && fixture.updater.getStatus().phase === 'downloading')

    fixture.setChannel('beta')
    fixture.updater.settingsChanged(new Set<SettingsSection>(['updates']))

    expect(downloadSignal?.aborted).toBe(true)
    expect(fixture.updater.getStatus()).toMatchObject({
      channel: 'beta',
      phase: 'checking',
      state: { kind: 'checking', manual: true },
      requestId: null,
      initiator: null,
      progress: null,
    })

    await waitFor(() => streamCancelled && fixture.updater.getStatus().phase === 'available')
    expect(fixture.updater.getStatus()).toMatchObject({
      channel: 'beta',
      phase: 'available',
      state: { kind: 'available', version: fixture.betaVersion, mode: 'install' },
      requestId: null,
      initiator: null,
      progress: null,
    })
    expect(
      readdirSync(fixture.tmpDir).filter((name) => name.startsWith('kettu-daemon-stage-')),
    ).toHaveLength(0)
    expect(fixture.runInstall).not.toHaveBeenCalled()

    // Manual download now installs the beta package cleanly.
    await fixture.updater.download(initiator)
    await waitFor(() => fixture.runInstall.mock.calls.length === 1)
    expect(fixture.updater.getStatus().phase).toBe('restarting')
    expect(fixture.runInstall).toHaveBeenCalledWith(
      expect.stringContaining(fixture.betaVersion),
      ['--version', fixture.betaVersion],
      expect.any(Object),
    )
  })

  it('discards late stable download completion if a superseded transfer finishes after stable -> beta', async () => {
    let releaseStablePackage!: () => void
    const stablePackageGate = new Promise<void>((resolve) => {
      releaseStablePackage = resolve
    })
    let stablePkgRequested = false
    const stablePkgUrl = `${BASE}/download/v0.1.86/${daemonPackageFile('linux', 'x64')}`

    const fixture = await makeDualChannelFixture({
      interceptFetch: async (url, init, delegate) => {
        if (url === stablePkgUrl) {
          stablePkgRequested = true
          // Intentionally ignore init.signal until released to test late completion cleanup.
          await stablePackageGate
          return delegate(url, { ...init, signal: undefined })
        }
        return delegate(url, init)
      },
    })

    fixture.updater.startRemoteDownload(initiator)
    await waitFor(() => stablePkgRequested && fixture.updater.getStatus().phase === 'downloading')

    fixture.setChannel('beta')
    fixture.updater.settingsChanged(new Set<SettingsSection>(['updates']))
    await waitFor(() => fixture.updater.getStatus().phase === 'available')

    releaseStablePackage()
    await new Promise((resolve) => setTimeout(resolve, 40))

    expect(fixture.updater.getStatus()).toMatchObject({
      channel: 'beta',
      phase: 'available',
      state: { kind: 'available', version: fixture.betaVersion, mode: 'install' },
    })
    expect(
      readdirSync(fixture.tmpDir).filter((name) => name.startsWith('kettu-daemon-stage-')),
    ).toHaveLength(0)
    expect(fixture.runInstall).not.toHaveBeenCalled()
  })

  it('keeps restarting intact when switching stable -> beta after install launch', async () => {
    let resolveExit!: (result: { code: number | null; signal: NodeJS.Signals | null }) => void
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        resolveExit = resolve
      },
    )
    const runInstall = vi.fn(async () => ({ exited }))

    const fixture = await makeDualChannelFixture({ runInstall })

    fixture.updater.startRemoteDownload(initiator)
    await waitFor(() => fixture.updater.getStatus().phase === 'restarting')
    const requestsBeforeSwitch = [...fixture.requests]

    fixture.setChannel('beta')
    fixture.updater.settingsChanged(new Set<SettingsSection>(['updates']))

    expect(fixture.updater.getStatus()).toMatchObject({
      channel: 'beta',
      phase: 'restarting',
      state: { kind: 'ready', version: fixture.stableVersion },
    })
    expect(fixture.requests).toEqual(requestsBeforeSwitch)

    // The in-flight install handle still settles normally if the install script fails.
    resolveExit({ code: 1, signal: null })
    await waitFor(() => fixture.updater.getStatus().phase === 'failed')
    expect(fixture.updater.getStatus().channel).toBe('beta')
  })

  it('handles rapid stable -> beta -> stable switches during an active download and beta -> stable during accepted without stranding busy state', async () => {
    // Part A: stable downloading -> switch to beta (check in flight) -> immediately switch back to stable.
    let stableDownloadSignal: AbortSignal | null | undefined
    let betaCheckSignal: AbortSignal | null | undefined
    let stablePkgStarted = false
    let betaCheckStarted = false
    const stablePkgUrl = `${BASE}/download/v0.1.86/${daemonPackageFile('linux', 'x64')}`

    const rapid = await makeDualChannelFixture({
      interceptFetch: async (url, init, delegate) => {
        if (url === stablePkgUrl && !stablePkgStarted) {
          stablePkgStarted = true
          stableDownloadSignal = init?.signal
          return waitForAbort(init?.signal)
        }
        if (url === `${BASE}/beta/latest`) {
          betaCheckStarted = true
          betaCheckSignal = init?.signal
          return waitForAbort(init?.signal)
        }
        return delegate(url, init)
      },
    })

    rapid.updater.startRemoteDownload(initiator)
    await waitFor(() => stablePkgStarted && rapid.updater.getStatus().phase === 'downloading')

    rapid.setChannel('beta')
    rapid.updater.settingsChanged(new Set<SettingsSection>(['updates']))
    expect(stableDownloadSignal?.aborted).toBe(true)
    await waitFor(() => betaCheckStarted && rapid.updater.getStatus().phase === 'checking')

    rapid.setChannel('stable')
    rapid.updater.settingsChanged(new Set<SettingsSection>(['updates']))
    expect(betaCheckSignal?.aborted).toBe(true)
    expect(rapid.updater.getStatus()).toMatchObject({
      channel: 'stable',
      phase: 'idle',
      state: { kind: 'idle', checkedAt: null },
      requestId: null,
      initiator: null,
      progress: null,
    })

    // Manual stable check and install succeed afterward.
    const checked = await rapid.updater.check()
    expect(checked).toMatchObject({
      channel: 'stable',
      phase: 'available',
      state: { kind: 'available', version: rapid.stableVersion, mode: 'install' },
    })
    rapid.updater.startRemoteDownload(initiator)
    await waitFor(() => rapid.runInstall.mock.calls.length === 1)
    expect(rapid.runInstall).toHaveBeenCalledWith(
      expect.stringContaining(rapid.stableVersion),
      ['--version', rapid.stableVersion],
      expect.any(Object),
    )

    // Part B: beta -> stable while in accepted started directly from idle (state.kind === 'checking').
    let betaLookupSignal: AbortSignal | null | undefined
    let betaLookupStarted = false
    const betaAccepted = await makeDualChannelFixture({
      initialChannel: 'beta',
      interceptFetch: async (url, init, delegate) => {
        if (url === `${BASE}/beta/latest`) {
          betaLookupStarted = true
          betaLookupSignal = init?.signal
          return waitForAbort(init?.signal)
        }
        return delegate(url, init)
      },
    })

    const started = betaAccepted.updater.startRemoteDownload(initiator)
    expect(started).toMatchObject({
      channel: 'beta',
      phase: 'accepted',
      state: { kind: 'checking', manual: true },
    })
    await waitFor(() => betaLookupStarted)

    betaAccepted.setChannel('stable')
    betaAccepted.updater.settingsChanged(new Set<SettingsSection>(['updates']))
    expect(betaLookupSignal?.aborted).toBe(true)
    expect(betaAccepted.updater.getStatus()).toMatchObject({
      channel: 'stable',
      phase: 'idle',
      state: { kind: 'idle', checkedAt: null },
      requestId: null,
      initiator: null,
      progress: null,
    })

    const stableAfterBeta = await betaAccepted.updater.check()
    expect(stableAfterBeta).toMatchObject({
      channel: 'stable',
      phase: 'available',
      state: { kind: 'available', version: betaAccepted.stableVersion, mode: 'install' },
    })
  })

  it('cancels a just-staged stable download awaiting busyWork on stable -> beta and cleans up the staged directory', async () => {
    let releaseBusyProbe!: () => void
    const busyProbeGate = new Promise<void>((resolve) => {
      releaseBusyProbe = resolve
    })
    let busyProbeStarted = false

    const fixture = await makeDualChannelFixture({
      busyWork: async () => {
        busyProbeStarted = true
        await busyProbeGate
        return { sessions: [], terminals: [] }
      },
    })

    fixture.updater.startRemoteDownload(initiator)
    await waitFor(
      () =>
        busyProbeStarted &&
        fixture.updater.getStatus().phase === 'downloading' &&
        fixture.updater.getStatus().progress === 100,
    )
    expect(
      readdirSync(fixture.tmpDir).filter((name) => name.startsWith('kettu-daemon-stage-')),
    ).toHaveLength(1)

    fixture.setChannel('beta')
    fixture.updater.settingsChanged(new Set<SettingsSection>(['updates']))

    // Staged stable directory must be removed and beta check must start immediately.
    await waitFor(
      () =>
        readdirSync(fixture.tmpDir).filter((name) => name.startsWith('kettu-daemon-stage-'))
          .length === 0 && fixture.updater.getStatus().phase === 'available',
    )

    // Completing the stale busyWork probe must NOT launch the superseded stable install.
    releaseBusyProbe()
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(fixture.runInstall).not.toHaveBeenCalled()
    expect(fixture.updater.getStatus()).toMatchObject({
      channel: 'beta',
      phase: 'available',
      state: { kind: 'available', version: fixture.betaVersion, mode: 'install' },
    })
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
  it('lets a native install in a plain container update itself (#8530)', async () => {
    // What Docker, Podman and Kubernetes set in any container, whatever image it runs.
    const env = {
      container: 'docker',
      KUBERNETES_SERVICE_HOST: '10.96.0.1',
      [RELEASES_ENV]: BASE,
    }
    const { fetch } = releasesFetch({ [BASE]: { latest: '0.1.83', files: {} } })
    const updater = new DaemonUpdater({
      version: '0.1.80',
      bundleDir: await makeInstalledBundle('0.1.80'),
      service: true,
      container: runsFromDockerImage(env),
      env,
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel: 'stable' }),
      fetch,
      busyWork: async () => ({ sessions: [], terminals: [] }),
      onChanged: () => {},
    })
    activeUpdaters.push(updater)
    expect(updater.supported).toBe(true)
    expect(updater.unavailableReason).toBeNull()
  })

  it("recognizes Kettu's own Docker image by the variable its Dockerfile sets", async () => {
    const dockerfile = await readFile(
      path.resolve(import.meta.dirname, '../../tools/daemon/Dockerfile'),
      'utf8',
    )
    // The last stage is the published image.
    const image = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '))
    expect(image).toContain(`\nENV ${DOCKER_IMAGE_ENV}=1\n`)
    expect(runsFromDockerImage({ [DOCKER_IMAGE_ENV]: '1' })).toBe(true)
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

describe('DaemonUpdater incomplete busy-probe protection (#7472)', () => {
  async function makeMacosServiceFixture(options: {
    busyWork: (timeoutMs: number) => Promise<DaemonBusyWork>
    now?: () => number
    busyTimeoutMs?: number
    confirmationPollMs?: number
    idlePollMs?: number
    waitBusyStallMs?: number
    runInstall?: ReturnType<typeof vi.fn>
  }) {
    const bundleDir = await makeInstalledBundle('0.1.84')
    const tmpDir = await makeTempDir('kettu-daemon-updater-7472-')
    const key = keyPair()
    const pkgName = daemonPackageFile('darwin', 'arm64')
    const pkgBytes = Buffer.from('verified-darwin-arm64-daemon-0.1.86-payload')
    const pkgSha = createHash('sha256').update(pkgBytes).digest('hex')
    const checksums = `${pkgSha}  ${pkgName}\n`
    const targetVersion = '0.1.86'
    const runInstall = options.runInstall ?? vi.fn(async () => ({}))
    const changes: UpdateStatus[] = []
    const { fetch, requests } = releasesFetch({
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
      version: '0.1.84',
      bundleDir,
      service: true,
      platform: 'darwin',
      arch: 'arm64',
      env: { [RELEASES_ENV]: BASE },
      tmpDir,
      keys: [key.raw],
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel: 'stable' }),
      fetch,
      busyWork: options.busyWork,
      now: options.now,
      busyTimeoutMs: options.busyTimeoutMs ?? 50,
      confirmationPollMs: options.confirmationPollMs ?? 60_000,
      idlePollMs: options.idlePollMs ?? 60_000,
      waitBusyStallMs: options.waitBusyStallMs,
      runInstall: runInstall as never,
      installFlushMs: 0,
      onChanged: (status) => changes.push(status),
    })
    activeUpdaters.push(updater)
    return { updater, runInstall, changes, requests, targetVersion, tmpDir, pkgName }
  }

  it('never silently installs on macOS when the first terminal busy probe times out, and installs cleanly once confirmed idle or explicitly confirmed', async () => {
    const initiator = { kind: 'remote' as const, deviceId: 'dev-mac-1', deviceName: 'Mac' }
    const observedTimeouts: number[] = []
    let terminalMode: 'timeout' | 'busy' | 'idle' = 'timeout'

    const { updater, runInstall, requests, targetVersion, tmpDir } = await makeMacosServiceFixture({
      busyTimeoutMs: 50,
      busyWork: async (timeoutMs) => {
        observedTimeouts.push(timeoutMs)
        return collectDaemonBusyWork({
          platform: 'darwin',
          daemonPid: process.pid,
          service: true,
          timeoutMs,
          hosts: {
            status: () => ({
              agent: { state: 'ready', pid: 4100, restarts: 0 },
              terminal: { state: 'ready', pid: 4101, restarts: 0 },
              remote: { state: 'ready', pid: 4102, restarts: 0 },
            }),
            busySessionsChecked: async () => ({ sessions: [], covered: true }),
            busyTerminalsChecked: async () => {
              if (terminalMode === 'timeout') return { terminals: [], covered: false }
              if (terminalMode === 'busy') {
                return {
                  terminals: [
                    { id: 'term-1', projectPath: '/srv/app', title: 'sleep 60', pid: 555 },
                  ],
                  covered: true,
                }
              }
              return { terminals: [], covered: true }
            },
          },
        })
      },
    })

    // 1. First probe times out (covered: false, terminals: []): must NOT call runInstall.
    updater.startRemoteDownload(initiator)
    await waitFor(() => updater.getStatus().phase === 'awaiting_confirmation')

    const initial = updater.getStatus()
    expect(runInstall).not.toHaveBeenCalled()
    expect(initial.state).toEqual({ kind: 'ready', version: targetVersion })
    expect(initial.confirmation).toMatchObject({
      version: targetVersion,
      initiator,
      choices: ['now', 'cancel'],
      busy: {
        sessions: 0,
        waitableSessions: 0,
        terminals: 0,
        probeIncomplete: true,
        unsavedFiles: 0,
      },
    })
    expect(
      readdirSync(tmpDir).filter((name) => name.startsWith('kettu-daemon-stage-')),
    ).toHaveLength(1)

    // Disallowed whenIdle must be rejected while probe is incomplete.
    const requestId = initial.confirmation!.requestId
    expect(updater.confirm(requestId, 'whenIdle', initiator).phase).toBe('awaiting_confirmation')
    expect(runInstall).not.toHaveBeenCalled()

    // 2. Subsequent timeout keeps awaiting_confirmation intact and escalates the probe timeout.
    const stillIncomplete = await updater.refreshConfirmation()
    expect(stillIncomplete.phase).toBe('awaiting_confirmation')
    expect(stillIncomplete.confirmation?.requestId).toBe(requestId)
    expect(stillIncomplete.confirmation?.busy.probeIncomplete).toBe(true)
    expect(observedTimeouts).toEqual([50, 100])
    expect(runInstall).not.toHaveBeenCalled()

    // 3. Probe recovers and reports the active foreground terminal -> updates confirmation in place.
    terminalMode = 'busy'
    const revealedBusy = await updater.refreshConfirmation()
    expect(revealedBusy.phase).toBe('awaiting_confirmation')
    expect(revealedBusy.confirmation?.requestId).toBe(requestId)
    expect(revealedBusy.confirmation?.busy).toMatchObject({
      sessions: 0,
      terminals: 1,
      terminalDetails: [{ title: 'sleep 60', projectPath: '/srv/app', pid: 555 }],
    })
    expect(revealedBusy.confirmation?.busy.probeIncomplete).toBeUndefined()
    expect(revealedBusy.confirmation?.choices).toEqual(['now', 'whenIdle', 'cancel'])
    expect(runInstall).not.toHaveBeenCalled()

    // 4. Subsequent probe confirms host is genuinely idle -> clears confirmation back to ready without re-downloading.
    terminalMode = 'idle'
    const nowIdle = await updater.refreshConfirmation()
    expect(nowIdle).toMatchObject({
      phase: 'ready',
      state: { kind: 'ready', version: targetVersion },
      confirmation: null,
    })
    expect(runInstall).not.toHaveBeenCalled()

    // 5. Retrying restart reuses the staged package (no extra download requests) and installs cleanly.
    const requestsBeforeRetry = requests.length
    const restarted = updater.restart(initiator)
    expect(restarted.phase).toBe('accepted')
    await waitFor(() => runInstall.mock.calls.length === 1)
    expect(updater.getStatus().phase).toBe('restarting')
    expect(requests.length).toBe(requestsBeforeRetry)
  })

  it('allows explicit confirm(now) when busy probe is incomplete and preserves normal busy confirmation when covered', async () => {
    const initiator = { kind: 'remote' as const, deviceId: 'dev-mac-2', deviceName: 'Mac' }

    // A. Explicit confirm('now') installs cleanly despite incomplete terminal probe.
    const incompleteFixture = await makeMacosServiceFixture({
      busyWork: async () => ({
        sessions: [],
        terminals: [],
        sessionsCovered: true,
        terminalsCovered: false,
      }),
    })
    incompleteFixture.updater.startRemoteDownload(initiator)
    await waitFor(() => incompleteFixture.updater.getStatus().phase === 'awaiting_confirmation')
    expect(incompleteFixture.runInstall).not.toHaveBeenCalled()
    const incompleteReq = incompleteFixture.updater.getStatus().confirmation!.requestId
    const confirmed = incompleteFixture.updater.confirm(incompleteReq, 'now', initiator)
    expect(confirmed.phase).toBe('restarting')
    await waitFor(() => incompleteFixture.runInstall.mock.calls.length === 1)

    // B. Normal busy response (covered: true, active foreground terminal) keeps unchanged confirmation flow.
    const busyFixture = await makeMacosServiceFixture({
      busyWork: async () => ({
        sessions: [],
        terminals: [{ id: 'term-fg', projectPath: '/srv/app', title: 'sleep 60', pid: 777 }],
        sessionsCovered: true,
        terminalsCovered: true,
      }),
    })
    busyFixture.updater.startRemoteDownload(initiator)
    await waitFor(() => busyFixture.updater.getStatus().phase === 'awaiting_confirmation')
    expect(busyFixture.runInstall).not.toHaveBeenCalled()
    expect(busyFixture.updater.getStatus().confirmation).toMatchObject({
      choices: ['now', 'whenIdle', 'cancel'],
      busy: {
        sessions: 0,
        terminals: 1,
        terminalDetails: [{ title: 'sleep 60', projectPath: '/srv/app', pid: 777 }],
      },
    })
    expect(busyFixture.updater.getStatus().confirmation?.busy.probeIncomplete).toBeUndefined()
  })

  it('never treats an incomplete session probe or thrown busyWork error as confirmed-idle', async () => {
    const initiator = { kind: 'remote' as const, deviceId: 'dev-mac-3', deviceName: 'Mac' }

    const sessionTimeout = await makeMacosServiceFixture({
      busyWork: async () => ({
        sessions: [],
        terminals: [],
        sessionsCovered: false,
        terminalsCovered: true,
      }),
    })
    sessionTimeout.updater.startRemoteDownload(initiator)
    await waitFor(() => sessionTimeout.updater.getStatus().phase === 'awaiting_confirmation')
    expect(sessionTimeout.runInstall).not.toHaveBeenCalled()
    expect(sessionTimeout.updater.getStatus().confirmation).toMatchObject({
      choices: ['now', 'cancel'],
      busy: { sessions: 0, terminals: 0, probeIncomplete: true },
    })

    const thrownProbe = await makeMacosServiceFixture({
      busyWork: async () => {
        throw new Error('IPC channel unavailable')
      },
    })
    thrownProbe.updater.startRemoteDownload(initiator)
    await waitFor(() => thrownProbe.updater.getStatus().phase === 'awaiting_confirmation')
    expect(thrownProbe.runInstall).not.toHaveBeenCalled()
    expect(thrownProbe.updater.getStatus().confirmation).toMatchObject({
      choices: ['now', 'cancel'],
      busy: { sessions: 0, terminals: 0, probeIncomplete: true },
    })
  })

  it('waits for harness installs before restarting an otherwise idle daemon', async () => {
    const initiator = { kind: 'remote' as const, deviceId: 'desktop', deviceName: 'Desktop' }
    let harnessInstalling = true
    let polls = 0
    const { updater, runInstall } = await makeMacosServiceFixture({
      idlePollMs: 10,
      busyWork: async () => {
        polls++
        return { sessions: [], terminals: [], harnessInstalling }
      },
    })
    updater.startRemoteDownload(initiator)
    await waitFor(
      () => updater.getStatus().confirmation !== null || runInstall.mock.calls.length > 0,
    )
    expect(runInstall).not.toHaveBeenCalled()
    const confirmation = updater.getStatus().confirmation!
    expect(confirmation.busy.harnessInstalling).toBe(true)
    expect((await updater.runningWork()).harnessInstalling).toBe(true)
    expect(updater.confirm(confirmation.requestId, 'whenIdle', initiator).phase).toBe(
      'waiting_for_idle',
    )
    expect(updater.getStatus().restartWhenIdle).toEqual({ sessions: 0, harnessInstalling: true })
    const initialPolls = polls
    await waitFor(() => polls >= initialPolls + 3)
    expect(runInstall).not.toHaveBeenCalled()
    harnessInstalling = false
    await waitFor(() => runInstall.mock.calls.length === 1)
  })

  it('honors an explicit now confirmation during a harness install', async () => {
    const initiator = { kind: 'remote' as const, deviceId: 'desktop', deviceName: 'Desktop' }
    const { updater, runInstall } = await makeMacosServiceFixture({
      busyWork: async () => ({ sessions: [], terminals: [], harnessInstalling: true }),
    })
    updater.startRemoteDownload(initiator)
    await waitFor(() => Boolean(updater.getStatus().confirmation))
    updater.confirm(updater.getStatus().confirmation!.requestId, 'now', initiator)
    await waitFor(() => runInstall.mock.calls.length === 1)
  })

  it('never counts incomplete or failing probes as idle during waiting_for_idle, and requires two consecutive complete idle polls', async () => {
    const initiator = { kind: 'remote' as const, deviceId: 'dev-mac-4', deviceName: 'Mac' }
    let pollStep = 0
    const observedTimeouts: number[] = []
    const busyWork = async (timeoutMs: number): Promise<DaemonBusyWork> => {
      observedTimeouts.push(timeoutMs)
      pollStep++
      if (pollStep === 1) {
        return {
          sessions: [],
          terminals: [{ id: 'term-1', projectPath: '/srv/app', title: 'sleep 60', pid: 888 }],
          sessionsCovered: true,
          terminalsCovered: true,
        }
      }
      if (pollStep === 2) {
        // Terminal probe times out during wait-for-idle -> must NOT count toward idleConfirmStreak.
        return { sessions: [], terminals: [], sessionsCovered: true, terminalsCovered: false }
      }
      if (pollStep === 3) {
        // Session probe times out -> must NOT count toward idleConfirmStreak.
        return { sessions: [], terminals: [], sessionsCovered: false, terminalsCovered: true }
      }
      if (pollStep === 4) {
        // Thrown probe error -> must NOT count toward idleConfirmStreak.
        throw new Error('temporary probe failure')
      }
      if (pollStep === 5) {
        // First confirmed idle poll (streak 1/2).
        return { sessions: [], terminals: [], sessionsCovered: true, terminalsCovered: true }
      }
      if (pollStep === 6) {
        // Interrupted by another timeout -> streak resets to 0.
        return { sessions: [], terminals: [], sessionsCovered: true, terminalsCovered: false }
      }
      // Poll 7 & 8: two consecutive complete idle polls -> installs cleanly.
      return { sessions: [], terminals: [], sessionsCovered: true, terminalsCovered: true }
    }

    const { updater, runInstall } = await makeMacosServiceFixture({
      busyWork,
      busyTimeoutMs: 50,
      idlePollMs: 15,
    })

    updater.startRemoteDownload(initiator)
    await waitFor(() => updater.getStatus().phase === 'awaiting_confirmation')
    const reqId = updater.getStatus().confirmation!.requestId

    const waiting = updater.confirm(reqId, 'whenIdle', initiator)
    expect(waiting.phase).toBe('waiting_for_idle')
    expect(waiting.restartWhenIdle).toEqual({ sessions: 0, terminals: 1 })

    await waitFor(() => runInstall.mock.calls.length === 1)
    expect(pollStep).toBe(8)
    expect(updater.getStatus().phase).toBe('restarting')
    // Backoff escalated across polls 2 -> 3 -> 4 (50 -> 100 -> 200), reset on poll 5 (250), and reset after complete poll 5 -> 50.
    expect(observedTimeouts[0]).toBe(50)
    expect(observedTimeouts[1]).toBe(50)
    expect(observedTimeouts[2]).toBe(100)
    expect(observedTimeouts[3]).toBe(200)
    expect(observedTimeouts[4]).toBe(250)
    expect(observedTimeouts[5]).toBe(50)
    expect(observedTimeouts[6]).toBe(100)
    expect(observedTimeouts[7]).toBe(50)
  })

  it('stops waiting cleanly without installing when probes remain incomplete past waitBusyStallMs', async () => {
    const initiator = { kind: 'remote' as const, deviceId: 'dev-mac-5', deviceName: 'Mac' }
    let nowMs = 1_700_000_000_000
    let pollStep = 0

    const { updater, runInstall, targetVersion } = await makeMacosServiceFixture({
      now: () => nowMs,
      busyTimeoutMs: 25,
      idlePollMs: 10,
      waitBusyStallMs: 1_000,
      busyWork: async () => {
        pollStep++
        if (pollStep === 1) {
          return {
            sessions: [],
            terminals: [{ id: 'term-1', projectPath: '/srv/app', title: 'sleep 60', pid: 999 }],
            sessionsCovered: true,
            terminalsCovered: true,
          }
        }
        nowMs += 500
        return { sessions: [], terminals: [], sessionsCovered: true, terminalsCovered: false }
      },
    })

    updater.startRemoteDownload(initiator)
    await waitFor(() => updater.getStatus().phase === 'awaiting_confirmation')
    const reqId = updater.getStatus().confirmation!.requestId
    updater.confirm(reqId, 'whenIdle', initiator)

    await waitFor(() => updater.getStatus().phase === 'ready')
    expect(runInstall).not.toHaveBeenCalled()
    expect(updater.getStatus()).toMatchObject({
      phase: 'ready',
      state: { kind: 'ready', version: targetVersion },
      restartWhenIdle: null,
      outcome: {
        kind: 'failed',
        code: 'restart_failed',
      },
    })
  })

  it('re-enters awaiting_confirmation with a fresh requestId if a background terminal appears while waiting_for_idle', async () => {
    const initiator = { kind: 'remote' as const, deviceId: 'dev-mac-6', deviceName: 'Mac' }
    let pollStep = 0

    const { updater, runInstall } = await makeMacosServiceFixture({
      busyTimeoutMs: 50,
      idlePollMs: 15,
      busyWork: async () => {
        pollStep++
        if (pollStep === 1) {
          return {
            sessions: [],
            terminals: [{ id: 'term-fg', projectPath: '/srv/app', title: 'sleep 10', pid: 601 }],
            sessionsCovered: true,
            terminalsCovered: true,
          }
        }
        return {
          sessions: [],
          terminals: [
            {
              id: 'term-bg',
              projectPath: '/srv/app',
              title: 'nohup worker',
              pid: 602,
              background: true,
            },
          ],
          sessionsCovered: true,
          terminalsCovered: true,
        }
      },
    })

    updater.startRemoteDownload(initiator)
    await waitFor(() => updater.getStatus().phase === 'awaiting_confirmation')
    const initialReqId = updater.getStatus().confirmation!.requestId

    updater.confirm(initialReqId, 'whenIdle', initiator)
    expect(updater.getStatus().phase).toBe('waiting_for_idle')

    await waitFor(
      () =>
        updater.getStatus().phase === 'awaiting_confirmation' &&
        updater.getStatus().confirmation?.requestId !== initialReqId,
    )
    expect(runInstall).not.toHaveBeenCalled()
    expect(updater.getStatus().confirmation).toMatchObject({
      choices: ['now', 'cancel'],
      busy: {
        sessions: 0,
        terminals: 1,
        backgroundTerminals: 1,
      },
    })
  })

  it('allows the same initiator to switch from waiting_for_idle to restart confirmation while blocking other devices (#7105)', async () => {
    const deviceA = { kind: 'remote' as const, deviceId: 'dev-web-a', deviceName: 'Chrome' }
    const deviceB = { kind: 'remote' as const, deviceId: 'dev-web-b', deviceName: 'Safari' }

    const { updater, runInstall } = await makeMacosServiceFixture({
      busyTimeoutMs: 50,
      idlePollMs: 500,
      busyWork: async () => ({
        sessions: [
          {
            sessionId: 'sess-active',
            agentId: 'codex',
            title: 'Working',
            turnStartedAt: 1_700_000_000_000,
            background: null,
          },
        ],
        terminals: [],
        sessionsCovered: true,
        terminalsCovered: true,
      }),
    })

    updater.startRemoteDownload(deviceA)
    await waitFor(() => updater.getStatus().phase === 'awaiting_confirmation')
    const req1 = updater.getStatus().confirmation!.requestId

    updater.confirm(req1, 'whenIdle', deviceA)
    expect(updater.getStatus().phase).toBe('waiting_for_idle')

    // A different remote device cannot override deviceA's active idle wait.
    const blocked = updater.restart(deviceB)
    expect(blocked.phase).toBe('waiting_for_idle')
    expect(runInstall).not.toHaveBeenCalled()

    // The initiating device can override waiting_for_idle to trigger immediate restart confirmation.
    const accepted = updater.restart(deviceA)
    expect(accepted.phase).toBe('accepted')
    expect(accepted.restartWhenIdle).toBeNull()

    await waitFor(
      () =>
        updater.getStatus().phase === 'awaiting_confirmation' &&
        updater.getStatus().confirmation?.requestId !== req1,
    )
    const req2 = updater.getStatus().confirmation!.requestId
    const confirmed = updater.confirm(req2, 'now', deviceA)
    expect(confirmed.phase).toBe('restarting')
    await waitFor(() => runInstall.mock.calls.length === 1)
  })

  it('checks later sources when the first source matches the running version and keeps idle if later source fails', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-ru-multi-'))
    cleanupDirs.push(tmpDir)
    const bundleDir = path.join(tmpDir, 'versions', '1.0.0', 'daemon')
    const key = keyPair()

    const newerFetch = releasesFetch({
      [DOWNLOADS]: { latest: '1.0.0', files: {} },
      [RELEASES]: { latest: '1.0.1', files: {} },
    })
    const updater1 = new DaemonUpdater({
      version: '1.0.0',
      bundleDir,
      service: true,
      env: {},
      tmpDir,
      keys: [key.raw],
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel: 'stable' }),
      fetch: newerFetch.fetch,
      busyWork: async () => ({ sessions: [], terminals: [] }),
      onChanged: () => {},
    })
    activeUpdaters.push(updater1)

    const found = await updater1.check()
    expect(found.state).toEqual({ kind: 'available', version: '1.0.1', mode: 'install' })
    expect(newerFetch.requests).toContain(`${DOWNLOADS}/latest`)
    expect(newerFetch.requests).toContain(`${RELEASES}/latest`)

    const fallbackBase = releasesFetch({
      [DOWNLOADS]: { latest: '1.0.0', files: {} },
    })
    const updater2 = new DaemonUpdater({
      version: '1.0.0',
      bundleDir,
      service: true,
      env: {},
      tmpDir,
      keys: [key.raw],
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel: 'stable' }),
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).startsWith(RELEASES)) {
          return new Response('unavailable', { status: 503 })
        }
        return fallbackBase.fetch(input, init)
      }) as typeof fetch,
      busyWork: async () => ({ sessions: [], terminals: [] }),
      onChanged: () => {},
    })
    activeUpdaters.push(updater2)

    const sameStatus = await updater2.check()
    expect(sameStatus.state.kind).toBe('idle')
    expect(sameStatus.phase).toBe('idle')
  })
})
