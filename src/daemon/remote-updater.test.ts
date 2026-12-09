import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BusySession, BusyTerminal } from '@shared/host-control'
import type { ProxySettings } from '@shared/settings'
import type { UpdateInitiator, UpdateStatus } from '@shared/updates'
import {
  buildDaemonInstallEnv,
  cleanupStaleUpdateTempArtifacts,
  DAEMON_UPDATE_LOG_FILE,
  DaemonUpdater,
  spawnDetachedInstallScript,
  UPDATE_WORK_DIR_PREFIX,
  type DaemonBusyWork,
  type DaemonUpdaterDeps,
  type InstallExecutionHandle,
} from './remote-updater'
import { STAGE_DIR_PREFIX } from './package-download'
import { CHECKSUMS, INSTALL_SCRIPT } from './signed-release'
import { keyPair, releasesFetch, signedFiles, type TestPlace } from './testing/releases'
import { CHECKSUMS_ENV, DOWNLOADS, PACKAGE_FILE_ENV, RELEASES, RELEASES_ENV } from './update'

const release = keyPair()
const SCRIPT = '#!/bin/sh\necho upgrading\n'
const PACKAGE_FILE = 'kettu-daemon-linux-x64.tar.gz'
const PACKAGE_BYTES = Buffer.from('fake-kettu-daemon-tar-gz-payload-'.repeat(64))
const PACKAGE_SHA256 = createHash('sha256').update(PACKAGE_BYTES).digest('hex')
const SUMS = `${PACKAGE_SHA256}  ${PACKAGE_FILE}\n`

const REMOTE_INITIATOR: UpdateInitiator = {
  kind: 'remote',
  deviceId: 'dev_0123456789abcdef',
  deviceName: 'MacBook Pro',
}

const signed = (version = '0.2.0', packageBody: Buffer | string = PACKAGE_BYTES) => ({
  ...signedFiles(version, { [INSTALL_SCRIPT]: SCRIPT, [CHECKSUMS]: SUMS }, release.privateKey),
  [`${version}/${PACKAGE_FILE}`]: packageBody,
})

const place = (files: Record<string, string | Uint8Array>, latest = '0.2.0'): TestPlace => ({
  latest,
  files,
})

const tempRoots: string[] = []
const updatersToStop: DaemonUpdater[] = []

function makeTmpDir(prefix = 'kettu-updater-test-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

afterEach(() => {
  for (const updater of updatersToStop.splice(0)) updater.stop()
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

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
  const { fetch, requests } = releasesFetch(places)
  const tmpDir = overrides.tmpDir ?? makeTmpDir()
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
    tmpDir,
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
  updatersToStop.push(updater)
  return {
    updater,
    tmpDir,
    requests,
    statuses,
    installs,
    setBusy: (next: DaemonBusyWork) => {
      busy = next
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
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

  it('verifies signatures, downloads and checksums package in downloading phase, and passes KETTU_PACKAGE_FILE to install', async () => {
    const t = makeUpdater({ [DOWNLOADS]: place(signed('0.2.0'), '0.2.0') })
    const accepted = t.updater.startRemoteDownload(REMOTE_INITIATOR)
    expect(accepted.phase).toBe('accepted')

    await waitFor(() => t.installs.length === 1)
    expect(t.updater.getStatus().phase).toBe('restarting')
    expect(t.installs[0]?.script).toBe(SCRIPT)
    expect(t.installs[0]?.args).toEqual(['--version', '0.2.0'])
    expect(t.installs[0]?.env[CHECKSUMS_ENV]).toBe(SUMS)

    const stagedPath = t.installs[0]?.env[PACKAGE_FILE_ENV]
    expect(stagedPath).toBeTruthy()
    expect(existsSync(stagedPath!)).toBe(true)
    expect(readFileSync(stagedPath!).equals(PACKAGE_BYTES)).toBe(true)

    // 下载阶段应当先完成 5% -> 100% 进度推进，随后才进入 restarting。
    const downloadingPercents = t.statuses
      .filter((entry) => entry.phase === 'downloading')
      .map((entry) => entry.progress)
    expect(downloadingPercents[0]).toBe(5)
    expect(downloadingPercents.at(-1)).toBe(100)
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

  it('supports immediate restart and cancellation during confirmation, reusing staged package without re-downloading', async () => {
    const t = makeUpdater({ [DOWNLOADS]: place(signed('0.2.0'), '0.2.0') })
    const term: BusyTerminal = { id: 't1', projectPath: '/proj', title: 'npm test' }
    t.setBusy({ sessions: [], terminals: [term] })

    t.updater.startRemoteDownload(REMOTE_INITIATOR)
    await waitFor(() => t.updater.getStatus().phase === 'awaiting_confirmation')
    const req1 = t.updater.getStatus().confirmation!.requestId
    const downloadCountBeforeCancel = t.requests.filter((u) => u.endsWith(PACKAGE_FILE)).length
    expect(downloadCountBeforeCancel).toBe(1)

    const cancelled = t.updater.confirm(req1, 'cancel', REMOTE_INITIATOR)
    expect(cancelled.phase).toBe('cancelled')
    expect(cancelled.state).toEqual({ kind: 'ready', version: '0.2.0' })
    expect(cancelled.outcome?.code).toBe('user_cancelled')

    // Calling restart reuses the already verified and staged package without re-downloading, with a fresh requestId.
    t.updater.restart(REMOTE_INITIATOR)
    await waitFor(() => t.updater.getStatus().phase === 'awaiting_confirmation')
    expect(t.requests.filter((u) => u.endsWith(PACKAGE_FILE)).length).toBe(1)
    const req2 = t.updater.getStatus().confirmation!.requestId
    expect(req2).not.toBe(req1)
    t.updater.confirm(req2, 'now', REMOTE_INITIATOR)
    await waitFor(() => t.installs.length === 1)
    expect(t.updater.getStatus().phase).toBe('restarting')
  })

  it('本地暂存包被外部清理后再次 restart 会自动重新下载并校验', async () => {
    const t = makeUpdater({ [DOWNLOADS]: place(signed('0.2.0'), '0.2.0') })
    t.setBusy({ sessions: [busySession('s1')], terminals: [] })

    t.updater.startRemoteDownload(REMOTE_INITIATOR)
    await waitFor(() => t.updater.getStatus().phase === 'awaiting_confirmation')
    const req1 = t.updater.getStatus().confirmation!.requestId
    t.updater.confirm(req1, 'cancel', REMOTE_INITIATOR)

    // 模拟系统清理了临时目录里的暂存包。
    for (const entry of readdirSync(t.tmpDir)) {
      if (entry.startsWith(STAGE_DIR_PREFIX)) {
        rmSync(path.join(t.tmpDir, entry), { recursive: true, force: true })
      }
    }

    t.setBusy({ sessions: [], terminals: [] })
    t.updater.restart(REMOTE_INITIATOR)
    await waitFor(() => t.installs.length === 1)
    expect(t.requests.filter((u) => u.endsWith(PACKAGE_FILE)).length).toBe(2)
    expect(existsSync(t.installs[0]!.env[PACKAGE_FILE_ENV]!)).toBe(true)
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

  it('安装包 SHA-256 校验失败时直接进入 failed 并清理临时文件，不进入 restarting', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const t = makeUpdater({
        [DOWNLOADS]: place(signed('0.2.0', 'tampered-bytes'), '0.2.0'),
        [RELEASES]: place(signed('0.2.0', 'tampered-bytes'), '0.2.0'),
      })
      t.updater.startRemoteDownload(REMOTE_INITIATOR)
      await waitFor(() => t.updater.getStatus().phase === 'failed')

      const status = t.updater.getStatus()
      expect(status.outcome?.code).toBe('download_failed')
      expect(status.outcome?.message).toMatch(/Checksum mismatch/)
      expect(t.installs).toHaveLength(0)
      expect(t.statuses.some((entry) => entry.phase === 'restarting')).toBe(false)
      expect(readdirSync(t.tmpDir)).toEqual([])
    } finally {
      warnSpy.mockRestore()
    }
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

  it('向 install.sh 注入 settings.json 自定义代理（含 SOCKS5 与回环 NO_PROXY）以及 GitHub-only 下载源兜底', async () => {
    const proxy: ProxySettings = {
      mode: 'custom',
      url: 'socks5h://127.0.0.1:1080',
      noProxy: 'corp.internal',
    }
    const t = makeUpdater(
      { [RELEASES]: place(signed('0.2.0'), '0.2.0') },
      {
        proxy: () => proxy,
        releaseOptions: () => ({ cloudEnabled: true, source: 'github' }),
      },
    )

    t.updater.startRemoteDownload(REMOTE_INITIATOR)
    await waitFor(() => t.installs.length === 1)

    // 严格遵守 GitHub-only，未访问 download.kettu.sh。
    expect(t.requests.some((url) => url.startsWith(DOWNLOADS))).toBe(false)
    expect(t.requests.some((url) => url.startsWith(RELEASES))).toBe(true)

    const env = t.installs[0]!.env
    expect(env.HTTP_PROXY).toBe('socks5h://127.0.0.1:1080')
    expect(env.HTTPS_PROXY).toBe('socks5h://127.0.0.1:1080')
    expect(env.ALL_PROXY).toBe('socks5h://127.0.0.1:1080')
    expect(env.all_proxy).toBe('socks5h://127.0.0.1:1080')
    expect(env.NO_PROXY).toBe('corp.internal,localhost,127.0.0.1,::1')
    expect(env[RELEASES_ENV]).toBe(RELEASES)
    expect(env[CHECKSUMS_ENV]).toBe(SUMS)
    expect(env[PACKAGE_FILE_ENV]).toBeTruthy()
  })

  it('下载阶段被取消时真正中止进行中的网络请求并清理暂存目录', async () => {
    let packageRequestAborted = false
    const { fetch: baseFetch } = releasesFetch({
      [DOWNLOADS]: place(signed('0.2.0'), '0.2.0'),
    })
    const hangingPackageFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (!url.endsWith(PACKAGE_FILE)) return baseFetch(input, init)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(PACKAGE_BYTES.subarray(0, 64))
          init?.signal?.addEventListener(
            'abort',
            () => {
              packageRequestAborted = true
            },
            { once: true },
          )
        },
      })
      return new Response(stream, {
        headers: { 'content-length': String(PACKAGE_BYTES.byteLength) },
      })
    }) as typeof fetch

    const t = makeUpdater({}, { fetch: hangingPackageFetch })
    t.updater.startRemoteDownload(REMOTE_INITIATOR)
    await waitFor(() => t.updater.getStatus().phase === 'downloading')

    const cancelled = t.updater.cancel('remote')
    expect(cancelled.phase).toBe('cancelled')
    await waitFor(() => packageRequestAborted)
    await waitFor(() => readdirSync(t.tmpDir).length === 0)
  })

  it('安装脚本非 0 退出时立即跳出 restarting 进入 failed 并支持重试，避免状态机死锁', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      let attempt = 0
      let resolveExit!: (result: { code: number; signal: null; logTail: string }) => void
      const t = makeUpdater(
        { [DOWNLOADS]: place(signed('0.2.0'), '0.2.0') },
        {
          runInstall: async (): Promise<InstallExecutionHandle> => {
            attempt++
            if (attempt === 1) {
              return {
                exited: new Promise((resolve) => {
                  resolveExit = resolve
                }),
              }
            }
            return {}
          },
        },
      )

      t.updater.startRemoteDownload(REMOTE_INITIATOR)
      await waitFor(() => t.updater.getStatus().phase === 'restarting')

      resolveExit({
        code: 1,
        signal: null,
        logTail: 'kettu install: glibc 2.28 required',
      })
      await waitFor(() => t.updater.getStatus().phase === 'failed')

      const failed = t.updater.getStatus()
      expect(failed.outcome?.code).toBe('install_failed')
      expect(failed.outcome?.message).toContain('exited with code 1')
      expect(failed.outcome?.message).toContain('glibc 2.28 required')

      // 脱离 restarting 后，用户点击重试能够再次拉起更新而不是空转。
      const retried = t.updater.startRemoteDownload(REMOTE_INITIATOR)
      expect(retried.phase).toBe('accepted')
      await waitFor(() => attempt === 2)
      expect(t.updater.getStatus().phase).toBe('restarting')
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('安装脚本在 restarting 阶段卡死超时后自动收敛为 restart_failed 并解锁重试', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const t = makeUpdater(
        { [DOWNLOADS]: place(signed('0.2.0'), '0.2.0') },
        {
          restartTimeoutMs: 60,
          runInstall: async () => ({
            // 模拟永不退出的卡死安装脚本。
            exited: new Promise(() => {}),
          }),
        },
      )

      t.updater.startRemoteDownload(REMOTE_INITIATOR)
      await waitFor(() => t.updater.getStatus().phase === 'restarting')
      await waitFor(() => t.updater.getStatus().phase === 'failed')

      const status = t.updater.getStatus()
      expect(status.outcome?.code).toBe('restart_failed')
      expect(status.outcome?.message).toMatch(/did not restart into 0\.2\.0/)

      // 超时收敛后 check() 不再被 restarting 拦截。
      const checked = await t.updater.check()
      expect(checked.phase).toBe('ready')
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe('buildDaemonInstallEnv', () => {
  it('在自定义空代理模式下清除原有环境代理，并按源策略决定是否透传 KETTU_RELEASES_URL', () => {
    const cleared = buildDaemonInstallEnv({
      baseEnv: {
        PATH: '/usr/bin:/bin',
        HTTP_PROXY: 'http://stale:8080',
        https_proxy: 'http://stale:8080',
        ALL_PROXY: 'socks5://stale:1080',
        KETTU_RELEASES_URL: 'https://stale.example/releases',
      },
      proxy: { mode: 'custom', url: '', noProxy: '' },
      platform: 'linux',
      checksums: SUMS,
      sources: [DOWNLOADS, RELEASES],
      packageFile: '/tmp/pkg.tar.gz',
    })

    expect(cleared.fullEnv.HTTP_PROXY).toBeUndefined()
    expect(cleared.fullEnv.https_proxy).toBeUndefined()
    expect(cleared.fullEnv.ALL_PROXY).toBeUndefined()
    expect(cleared.fullEnv[RELEASES_ENV]).toBeUndefined()
    expect(cleared.overrides.HTTP_PROXY).toBeUndefined()
    expect(cleared.overrides[RELEASES_ENV]).toBeUndefined()
    expect(cleared.overrides[PACKAGE_FILE_ENV]).toBe('/tmp/pkg.tar.gz')
  })
})

describe('spawnDetachedInstallScript & cleanupStaleUpdateTempArtifacts', () => {
  it('将预下载包移入工作目录、注入代理与下载源、保留持久安装日志并退出后清理临时目录', async () => {
    const tmpDir = makeTmpDir()
    const logDir = makeTmpDir('kettu-updater-log-')
    const stageDir = mkdtempSync(path.join(tmpDir, STAGE_DIR_PREFIX))
    const stagedFile = path.join(stageDir, PACKAGE_FILE)
    writeFileSync(stagedFile, PACKAGE_BYTES)

    const envReport = path.join(logDir, 'captured-env.txt')
    const testScript = [
      '#!/bin/sh',
      'set -eu',
      `printf 'PROXY=%s\\nPKG=%s\\nREL=%s\\nSUM=%s\\n' "$HTTPS_PROXY" "$KETTU_PACKAGE_FILE" "$KETTU_RELEASES_URL" "$(printf '%s' "$KETTU_CHECKSUMS" | head -n 1)" > '${envReport}'`,
      '[ -f "$KETTU_PACKAGE_FILE" ]',
      'echo "install failed on purpose" >&2',
      'exit 2',
      '',
    ].join('\n')

    const { fullEnv, overrides } = buildDaemonInstallEnv({
      baseEnv: { PATH: '/usr/bin:/bin', HOME: tmpDir },
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '' },
      platform: 'linux',
      checksums: SUMS,
      sources: [RELEASES],
      packageFile: stagedFile,
    })

    const handle = await spawnDetachedInstallScript(
      testScript,
      ['--version', '0.2.0'],
      overrides,
      fullEnv,
      {
        packageFile: stagedFile,
        logDir,
        tmpDir,
        version: '0.2.0',
        detachCgroup: false,
      },
    )

    const exit = await handle.exited!
    expect(exit.code).toBe(2)
    expect(exit.logTail).toContain('install failed on purpose')
    expect(exit.logFile).toBe(path.join(logDir, DAEMON_UPDATE_LOG_FILE))
    expect(readFileSync(exit.logFile!, 'utf8')).toContain('install failed on purpose')

    const captured = readFileSync(envReport, 'utf8')
    expect(captured).toContain('PROXY=http://127.0.0.1:7890')
    expect(captured).toContain(`REL=${RELEASES}`)
    expect(captured).toContain(`SUM=${SUMS.trim()}`)
    expect(captured).toContain(UPDATE_WORK_DIR_PREFIX)

    // 退出后原 stageDir 与工作目录均已自动清理，无残留。
    expect(existsSync(stageDir)).toBe(false)
    await waitFor(() => readdirSync(tmpDir).length === 0)
  })

  it('仅清理超过时效阈值的残留临时目录与 versions/.install.*，保留近期活跃目录', async () => {
    const tmpDir = makeTmpDir()
    const versionsDir = makeTmpDir('kettu-versions-')
    const now = 10_000_000_000
    const oldTime = new Date(now - 2 * 60 * 60 * 1000)
    const freshTime = new Date(now - 5 * 60 * 1000)

    const oldStage = path.join(tmpDir, `${STAGE_DIR_PREFIX}old`)
    const oldWork = path.join(tmpDir, `${UPDATE_WORK_DIR_PREFIX}old`)
    const freshStage = path.join(tmpDir, `${STAGE_DIR_PREFIX}fresh`)
    const unrelated = path.join(tmpDir, 'other-dir')
    const oldInstall = path.join(versionsDir, '.install.old')
    const freshInstall = path.join(versionsDir, '.install.fresh')
    const validVersion = path.join(versionsDir, '0.2.0')

    for (const dir of [
      oldStage,
      oldWork,
      freshStage,
      unrelated,
      oldInstall,
      freshInstall,
      validVersion,
    ]) {
      mkdirSync(dir, { recursive: true })
    }
    for (const dir of [oldStage, oldWork, unrelated, oldInstall, validVersion]) {
      utimesSync(dir, oldTime, oldTime)
    }
    for (const dir of [freshStage, freshInstall]) {
      utimesSync(dir, freshTime, freshTime)
    }

    const removed = await cleanupStaleUpdateTempArtifacts({
      tmpDir,
      versionsDir,
      maxAgeMs: 60 * 60 * 1000,
      now: () => now,
    })

    expect(removed).toBe(3)
    expect(existsSync(oldStage)).toBe(false)
    expect(existsSync(oldWork)).toBe(false)
    expect(existsSync(oldInstall)).toBe(false)
    expect(existsSync(freshStage)).toBe(true)
    expect(existsSync(freshInstall)).toBe(true)
    expect(existsSync(unrelated)).toBe(true)
    expect(existsSync(validVersion)).toBe(true)
  })
})
