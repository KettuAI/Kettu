import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { KnownHost, SshRoute } from '@shared/remote/hosts'
import type { HostStore } from './hosts'
import type { SshProgram, SshRun, SshSetupReport } from './ssh'
import { SshManaging, type SshManageClient } from './ssh-manage'

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeFakeSsh(dir: string, logPath: string, stdout = ''): SshProgram {
  const scriptPath = path.join(dir, 'fake-ssh.cjs')
  writeFileSync(
    scriptPath,
    `
const fs = require('node:fs');
const logPath = ${JSON.stringify(logPath)};
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
  fs.appendFileSync(logPath, stdin.slice(0, 80).replace(/\\n/g, ' ') + '\\n');
  process.stdout.write(${JSON.stringify(stdout)});
  process.exit(0);
});
`,
    'utf8',
  )
  return { command: process.execPath, args: [scriptPath] }
}

function readCalls(logPath: string): string[] {
  try {
    return readFileSync(logPath, 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
  } catch {
    return []
  }
}

const HOST_KEY = 'host-public-key-expected'
const OTHER_KEY = 'host-public-key-different'

const ROUTE: SshRoute = { target: 'dev@example-box', port: 4444 }

const HOST: KnownHost = {
  id: 'host-1',
  publicKey: HOST_KEY,
  name: 'example-box',
  platform: 'linux',
  version: '0.1.90',
  addresses: [],
  deviceName: 'MacBook',
  addedAt: 1,
  lastOnlineAt: 1,
  removed: false,
  ssh: ROUTE,
}

function okRun(stderr = ''): SshRun {
  return { code: 0, stdout: '', stderr, problem: null }
}

function makeClient(options: {
  ssh: SshProgram
  report: SshSetupReport
  setupStderr?: string
  online?: boolean
  clientVersion?: string
}): {
  client: SshManageClient
  installPlan: ReturnType<typeof vi.fn>
  reconnect: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
  sshSetup: ReturnType<typeof vi.fn>
} {
  const installPlan = vi.fn(async () => ({ script: 'echo fake-install\n' }))
  const reconnect = vi.fn(async () => {})
  const remove = vi.fn(async () => true)
  const sshSetup = vi.fn(async () => ({
    run: okRun(options.setupStderr),
    report: options.report,
  }))
  const hosts = {
    get: vi.fn(() => HOST),
    update: vi.fn(() => HOST),
  } as unknown as HostStore
  const client: SshManageClient = {
    ssh: options.ssh,
    options: {
      client: { version: options.clientVersion ?? '0.2.0' },
      hosts,
      changed: vi.fn(),
      log: vi.fn(),
    },
    installPlan,
    relayInstall: vi.fn(async () => okRun()),
    sshSetup,
    reconnect,
    retryOfflineHost: vi.fn(async () => {}),
    setSshStartup: vi.fn(),
    setSshIdleTimeout: vi.fn(),
    onlineOverSsh: vi.fn(() => options.online ?? false),
    remove,
  }
  return { client, installPlan, reconnect, remove, sshSetup }
}

describe('SshManaging host identity checks', () => {
  it('refuses update when the daemon reports no key or a different key, without running install', async () => {
    const cases: { name: string; report: SshSetupReport; stderr?: string; reason: string }[] = [
      {
        name: 'different public key',
        report: {
          system: { os: 'Linux', arch: 'x86_64' },
          version: '0.1.90',
          host: {
            publicKey: OTHER_KEY,
            name: 'other',
            platform: 'linux',
            version: '0.1.90',
            port: 4444,
          },
          service: true,
          failed: null,
        },
        reason: 'other_host',
      },
      {
        name: 'Kettu not installed',
        report: {
          system: { os: 'Linux', arch: 'x86_64' },
          version: null,
          host: null,
          service: null,
          failed: null,
        },
        reason: 'other_host',
      },
      {
        name: 'installed older version but daemon not running',
        report: {
          system: { os: 'Linux', arch: 'x86_64' },
          version: '0.1.90',
          host: null,
          service: null,
          failed: 3,
        },
        reason: 'ssh_not_running',
      },
      {
        name: 'installed current version but daemon not running',
        report: {
          system: { os: 'Linux', arch: 'x86_64' },
          version: '0.2.0',
          host: null,
          service: null,
          failed: 3,
        },
        reason: 'ssh_not_running',
      },
      {
        name: 'installed but setup failed for another reason',
        report: {
          system: { os: 'Linux', arch: 'x86_64' },
          version: '0.1.90',
          host: null,
          service: null,
          failed: 1,
        },
        stderr: 'permission denied reading daemon state\n',
        reason: 'ssh_failed',
      },
    ]

    for (const entry of cases) {
      const dir = tempDir('kettu-ssh-manage-upd-')
      const logPath = path.join(dir, 'ssh.log')
      const { client, installPlan, reconnect } = makeClient({
        ssh: makeFakeSsh(dir, logPath),
        report: entry.report,
        setupStderr: entry.stderr,
      })
      const result = await new SshManaging(client, HOST, ROUTE, new AbortController().signal).run({
        kind: 'update',
      })
      expect(result.ok, entry.name).toBe(false)
      if (!result.ok) expect(result.reason, entry.name).toBe(entry.reason)
      expect(installPlan, entry.name).not.toHaveBeenCalled()
      expect(reconnect, entry.name).not.toHaveBeenCalled()
      expect(readCalls(logPath), entry.name).toEqual([])
    }
  })

  it('refuses offline uninstall when the daemon reports no key or a different key, without running uninstall', async () => {
    const cases: { name: string; report: SshSetupReport; stderr?: string; reason: string }[] = [
      {
        name: 'different public key',
        report: {
          system: { os: 'Linux', arch: 'x86_64' },
          version: '0.1.90',
          host: {
            publicKey: OTHER_KEY,
            name: 'other',
            platform: 'linux',
            version: '0.1.90',
            port: 4444,
          },
          service: true,
          failed: null,
        },
        reason: 'other_host',
      },
      {
        name: 'Kettu not installed',
        report: {
          system: { os: 'Linux', arch: 'x86_64' },
          version: null,
          host: null,
          service: null,
          failed: null,
        },
        reason: 'other_host',
      },
      {
        name: 'installed but daemon not running',
        report: {
          system: { os: 'Linux', arch: 'x86_64' },
          version: '0.1.90',
          host: null,
          service: null,
          failed: 3,
        },
        reason: 'ssh_not_running',
      },
      {
        name: 'installed but setup failed for another reason',
        report: {
          system: { os: 'Linux', arch: 'x86_64' },
          version: '0.1.90',
          host: null,
          service: null,
          failed: 1,
        },
        stderr: 'unexpected setup failure\n',
        reason: 'ssh_failed',
      },
    ]

    for (const entry of cases) {
      const dir = tempDir('kettu-ssh-manage-uninst-')
      const logPath = path.join(dir, 'ssh.log')
      const { client, remove } = makeClient({
        ssh: makeFakeSsh(dir, logPath, 'kettu-uninstall done\n'),
        report: entry.report,
        setupStderr: entry.stderr,
        online: false,
      })
      const result = await new SshManaging(client, HOST, ROUTE, new AbortController().signal).run({
        kind: 'uninstall',
        data: true,
      })
      expect(result.ok, entry.name).toBe(false)
      if (!result.ok) expect(result.reason, entry.name).toBe(entry.reason)
      expect(remove, entry.name).not.toHaveBeenCalled()
      expect(readCalls(logPath), entry.name).toEqual([])
    }
  })

  it('allows update and uninstall when the running daemon reports the matching host key', async () => {
    const dir = tempDir('kettu-ssh-manage-ok-')
    const logPath = path.join(dir, 'ssh.log')
    const matchingReport: SshSetupReport = {
      system: { os: 'Linux', arch: 'x86_64' },
      version: '0.1.90',
      host: {
        publicKey: HOST_KEY,
        name: 'example-box',
        platform: 'linux',
        version: '0.1.90',
        port: 4444,
        service: true,
      },
      service: true,
      failed: null,
    }
    const upd = makeClient({
      ssh: makeFakeSsh(dir, logPath),
      report: matchingReport,
    })
    expect(
      await new SshManaging(upd.client, HOST, ROUTE, new AbortController().signal).run({
        kind: 'update',
      }),
    ).toEqual({ ok: true })
    expect(upd.installPlan).toHaveBeenCalledTimes(1)
    expect(readCalls(logPath)).toHaveLength(1)

    const logPath2 = path.join(dir, 'ssh-uninstall.log')
    const uninst = makeClient({
      ssh: makeFakeSsh(dir, logPath2, 'kettu-uninstall done\n'),
      report: matchingReport,
      online: false,
    })
    expect(
      await new SshManaging(uninst.client, HOST, ROUTE, new AbortController().signal).run({
        kind: 'uninstall',
        data: false,
      }),
    ).toEqual({ ok: true })
    expect(uninst.remove).toHaveBeenCalledWith(HOST.id)
    expect(readCalls(logPath2)).toHaveLength(1)

    const logPath3 = path.join(dir, 'ssh-uninstall-online.log')
    const onlineUninst = makeClient({
      ssh: makeFakeSsh(dir, logPath3, 'kettu-uninstall done\n'),
      report: {
        system: { os: 'Linux', arch: 'x86_64' },
        version: null,
        host: null,
        service: null,
        failed: null,
      },
      online: true,
    })
    expect(
      await new SshManaging(onlineUninst.client, HOST, ROUTE, new AbortController().signal).run({
        kind: 'uninstall',
        data: false,
      }),
    ).toEqual({ ok: true })
    expect(onlineUninst.sshSetup).not.toHaveBeenCalled()
    expect(onlineUninst.remove).toHaveBeenCalledWith(HOST.id)
    expect(readCalls(logPath3)).toHaveLength(1)
  })

  it('uses the same host verification rules when changing the SSH address', async () => {
    const dir = tempDir('kettu-ssh-manage-move-')
    const logPath = path.join(dir, 'ssh.log')
    const notInstalled = makeClient({
      ssh: makeFakeSsh(dir, logPath),
      report: {
        system: { os: 'Linux', arch: 'x86_64' },
        version: null,
        host: null,
        service: null,
        failed: null,
      },
    })
    expect(
      await new SshManaging(notInstalled.client, HOST, ROUTE, new AbortController().signal).run({
        kind: 'address',
        address: { target: 'dev@moved-box' },
      }),
    ).toEqual({ ok: false, reason: 'other_host' })

    const stopped = makeClient({
      ssh: makeFakeSsh(dir, logPath),
      report: {
        system: { os: 'Linux', arch: 'x86_64' },
        version: '0.1.90',
        host: null,
        service: null,
        failed: 3,
      },
    })
    expect(
      await new SshManaging(stopped.client, HOST, ROUTE, new AbortController().signal).run({
        kind: 'address',
        address: { target: 'dev@moved-box' },
      }),
    ).toEqual({ ok: false, reason: 'ssh_not_running' })
  })
})
