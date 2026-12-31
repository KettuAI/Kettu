import { spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type ProxySettings } from '@shared/settings'
import { SettingsStore } from '../main/settings'
import { HELP, parseCommand, PROXY_HELP } from './args'
import {
  callControl,
  ControlError,
  serveControl,
  type ControlHandlers,
  type ControlServer,
} from './control'
import {
  applyDaemonProcessProxy,
  ownRelayBypassUrl,
  resetDaemonProcessProxyForTests,
} from './proxy'
import {
  buildLiveProxyReport,
  buildProxyReport,
  daemonProxyStatusField,
  formatProxyReport,
  runProxyCommand,
} from './proxy-cli'
import { buildDaemonInstallEnv } from './remote-updater'
import { runningReport } from './report'

const cleanup: Array<{ server?: ControlServer; dir: string }> = []

afterEach(async () => {
  resetDaemonProcessProxyForTests()
  while (cleanup.length > 0) {
    const entry = cleanup.pop()!
    await entry.server?.close()
    await rm(entry.dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  cleanup.push({ dir })
  return dir
}

async function startProxyControl(
  overrides: Partial<ControlHandlers>,
): Promise<{ socketPath: string; dir: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-proxy-cli-'))
  const socketPath = path.join(dir, 'control.sock')
  const stub = async () => {
    throw new Error('unexpected call')
  }
  const handlers: ControlHandlers = {
    status: stub,
    'busy.get': stub,
    'host.socket': stub,
    'devices.list': stub,
    'devices.remove': stub,
    'requests.get': stub,
    'requests.subscribe': stub,
    'requests.answer': stub,
    'pair.open': stub,
    'pair.answer': stub,
    'direct.get': stub,
    'direct.port': stub,
    'direct.listen': stub,
    'direct.add': stub,
    'direct.remove': stub,
    'direct.web': stub,
    'web-admin.get': stub,
    'web-admin.set': stub,
    'terminal.get': stub,
    'terminal.set': stub,
    'relay.get': stub,
    'relay.use': stub,
    'relay.add': stub,
    'relay.remove': stub,
    'relay.toggle': stub,
    'relay.order': stub,
    'relay.mode': stub,
    'relay.set': stub,
    'ssh.setup': stub,
    'report.build': stub,
    'verbose.set': stub,
    'perf.set': stub,
    'account.reload': stub,
    'hosts.list': stub,
    'hosts.discover': stub,
    'hosts.pair': stub,
    'hosts.pairDiscovered': stub,
    'hosts.addSsh': stub,
    'hosts.pairMatch': stub,
    'hosts.remove': stub,
    'mcp.external.get': stub,
    'mcp.external.set': stub,
    'mcp.external.rotateToken': stub,
    'agents.cli.get': stub,
    'agents.cli.set': stub,
    'sync.status': stub,
    'sync.init': stub,
    'sync.restore': stub,
    'sync.handoff': stub,
    'sync.now': stub,
    'sync.setEnabled': stub,
    'sync.setDomain': stub,
    'sync.setBackend': stub,
    'sync.setAutoTrustHandoff': stub,
    'sync.setRequireExecutableGate': stub,
    'sync.reset': stub,
    'proxy.get': stub,
    'proxy.set': stub,
    ...overrides,
  }
  const server = await serveControl(socketPath, handlers, () => {})
  cleanup.push({ server, dir })
  return { socketPath, dir }
}

describe('kettu proxy CLI argument parsing (#5159)', () => {
  it('parses status, help, clear, off, and set subcommands', () => {
    expect(parseCommand(['proxy'])).toEqual({ kind: 'proxy-status' })
    expect(parseCommand(['proxy', 'status'])).toEqual({ kind: 'proxy-status' })
    expect(parseCommand(['proxy', '--help'])).toEqual({ kind: 'proxy-help' })
    expect(parseCommand(['proxy', '-h'])).toEqual({ kind: 'proxy-help' })
    expect(parseCommand(['proxy', 'help'])).toEqual({ kind: 'proxy-help' })
    expect(parseCommand(['proxy', 'clear'])).toEqual({ kind: 'proxy-clear' })
    expect(parseCommand(['proxy', 'off'])).toEqual({ kind: 'proxy-off' })

    expect(parseCommand(['proxy', 'set', 'http://127.0.0.1:7897'])).toEqual({
      kind: 'proxy-set',
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7897', noProxy: '' },
    })

    expect(parseCommand(['proxy', 'set', 'http://127.0.0.1:7897/'])).toEqual({
      kind: 'proxy-set',
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7897', noProxy: '' },
    })

    expect(
      parseCommand([
        'proxy',
        'set',
        'http://alice:s3cr3t@proxy.corp:8080',
        '--no-proxy',
        '10.0.0.0/8,.corp.local',
        '--mode',
        'custom',
      ]),
    ).toEqual({
      kind: 'proxy-set',
      proxy: {
        mode: 'custom',
        url: 'http://alice:s3cr3t@proxy.corp:8080',
        noProxy: '10.0.0.0/8,.corp.local',
      },
    })

    expect(parseCommand(['proxy', 'set', '--mode', 'environment'])).toEqual({
      kind: 'proxy-set',
      proxy: { mode: 'environment' },
    })
    expect(parseCommand(['proxy', 'set', '--mode', 'off'])).toEqual({
      kind: 'proxy-set',
      proxy: { mode: 'off' },
    })
  })

  it('rejects invalid URLs, SOCKS credentials, invalid modes, and misplaced options', () => {
    expect(parseCommand(['proxy', 'set']).kind).toBe('usage')
    expect(parseCommand(['proxy', 'set', 'not-a-url']).kind).toBe('usage')
    expect(parseCommand(['proxy', 'set', 'ftp://proxy.example:21']).kind).toBe('usage')
    for (const unsupported of ['socks4://127.0.0.1:1080', 'socks4a://127.0.0.1:1080']) {
      const parsed = parseCommand(['proxy', 'set', unsupported])
      expect(parsed.kind, unsupported).toBe('usage')
      if (parsed.kind === 'usage') {
        expect(parsed.message, unsupported).toMatch(/http/i)
        expect(parsed.message, unsupported).toMatch(/https/i)
        expect(parsed.message, unsupported).toMatch(/socks5/i)
      }
    }
    expect(parseCommand(['proxy', 'set', 'socks5://user:pass@127.0.0.1:1080']).kind).toBe('usage')
    for (const badPortUrl of [
      'http://127.0.0.1:0',
      'http://127.0.0.1:00',
      'socks5://127.0.0.1:0',
      'http://[::1]:0',
      'http://127.0.0.1:65536',
    ]) {
      const parsed = parseCommand(['proxy', 'set', badPortUrl])
      expect(parsed.kind, badPortUrl).toBe('usage')
      if (parsed.kind === 'usage') expect(parsed.message, badPortUrl).toMatch(/1 to 65535/i)
    }
    for (const bad of [
      'http://127.0.0.1:18080/some/path',
      'http://alice:s3cr3t@127.0.0.1:18080/some/path',
      'http://127.0.0.1:18080//',
      'http://127.0.0.1:18080?a=1',
      'http://alice:s3cr3t@127.0.0.1:18080?a=1',
      'http://127.0.0.1:18080#frag',
      'http://alice:s3cr3t@127.0.0.1:18080#frag',
    ]) {
      const parsed = parseCommand(['proxy', 'set', bad])
      expect(parsed.kind, bad).toBe('usage')
      if (parsed.kind === 'usage') {
        expect(parsed.message, bad).toMatch(/path|query|fragment/i)
        expect(parsed.message, bad).not.toContain('alice')
        expect(parsed.message, bad).not.toContain('s3cr3t')
      }
    }
    const socks4 = parseCommand(['proxy', 'set', 'socks4://127.0.0.1:1080'])
    expect(socks4.kind).toBe('usage')
    if (socks4.kind === 'usage') expect(socks4.message).toMatch(/not supported/i)
    expect(parseCommand(['proxy', 'set', '--mode', 'bogus']).kind).toBe('usage')
    expect(parseCommand(['proxy', 'set', 'http://127.0.0.1:7897', '--mode', 'off']).kind).toBe(
      'usage',
    )
    expect(
      parseCommand(['proxy', 'set', '--mode', 'environment', '--no-proxy', '.corp']).kind,
    ).toBe('usage')
    expect(parseCommand(['proxy', 'status', '--mode', 'off']).kind).toBe('usage')
    expect(parseCommand(['proxy', 'clear', '--no-proxy', '.corp']).kind).toBe('usage')
    expect(parseCommand(['proxy', 'off', '--mode', 'custom']).kind).toBe('usage')
    expect(parseCommand(['proxy', 'unknown']).kind).toBe('usage')
  })

  it('documents proxy subcommands in both global HELP and PROXY_HELP', () => {
    expect(HELP).toContain('proxy [status]')
    expect(HELP).toContain('proxy set <url>')
    expect(HELP).toContain('proxy clear')
    expect(HELP).toContain('--no-proxy <list>')
    expect(HELP).toContain('--mode <mode>')
    expect(PROXY_HELP).toContain('kettu proxy')
    expect(PROXY_HELP).toContain('ownRelay')
  })
})

describe('kettu proxy reporting, credential redaction, and ownRelay NO_PROXY (#5159)', () => {
  it('redacts embedded proxy credentials and displays auto-bypassed ownRelay host', () => {
    const report = buildProxyReport(
      {
        mode: 'custom',
        url: 'http://alice:super-secret@proxy.corp:8080',
        noProxy: '.corp.local',
      },
      { PATH: '/usr/bin' },
      'https://relay.selfhosted.internal:4443',
      true,
      'linux',
    )
    expect(report).toEqual({
      mode: 'custom',
      url: 'http://•••@proxy.corp:8080',
      noProxy: '.corp.local',
      effectiveUrl: 'http://•••@proxy.corp:8080',
      effectiveNoProxy: '.corp.local,localhost,127.0.0.1,::1,relay.selfhosted.internal',
      ownRelayHost: 'relay.selfhosted.internal',
      ownRelayHosts: ['relay.selfhosted.internal'],
      live: true,
    })

    const formatted = formatProxyReport(report, 'status')
    expect(formatted).not.toContain('alice')
    expect(formatted).not.toContain('super-secret')
    expect(formatted).toContain('http://•••@proxy.corp:8080')
    expect(formatted).toContain('relay.selfhosted.internal')
  })

  it('redacts credentials inherited from environment proxy variables', () => {
    const report = buildProxyReport(
      { mode: 'environment' },
      { HTTPS_PROXY: 'http://token123@env-proxy.local:3128', NO_PROXY: '.lan' },
      'https://10.10.0.5:4443',
      false,
      'linux',
    )
    expect(report.effectiveUrl).toBe('http://•••@env-proxy.local:3128')
    expect(report.effectiveNoProxy).toBe('.lan,localhost,127.0.0.1,::1,10.10.0.5')
    const formatted = formatProxyReport(report, 'status')
    expect(formatted).not.toContain('token123')
  })

  it('reports invalid environment proxy variables as direct with redacted warnings (#11718)', async () => {
    const dataDir = await makeTempDir('kettu-proxy-bad-env-')
    const socketPath = path.join(dataDir, 'missing.sock')

    for (const [env, expectedPattern] of [
      [{ HTTPS_PROXY: 'not a url' }, /http.*https.*socks5/i],
      [
        { HTTP_PROXY: 'http://alice:s3cr3t@127.0.0.1:3128/path', NO_PROXY: '.corp.local' },
        /path, query, or fragment/i,
      ],
      [{ HTTP_PROXY: 'http://alice:s3cr3t@127.0.0.1:99999' }, /1 to 65535/i],
      [{ HTTPS_PROXY: 'socks4://127.0.0.1:1080' }, /not supported/i],
      [{ HTTPS_PROXY: 'http://alice:p#ss@proxy.test:8' }, /http.*https.*socks5/i],
      [{ HTTPS_PROXY: 'http://alice:123#p#ss@proxy.test:8' }, /path, query, or fragment/i],
    ] as Array<[NodeJS.ProcessEnv, RegExp]>) {
      const offline = await runProxyCommand({
        socketPath,
        dataPath: dataDir,
        command: { kind: 'proxy-status' },
        env,
        platform: 'linux',
      })
      expect(offline.report.mode).toBe('environment')
      expect(offline.report.effectiveUrl).toBeNull()
      expect(offline.report.effectiveNoProxy).toBe(env.NO_PROXY ?? null)
      expect(offline.report.inactiveDirect).toBe(true)
      expect(offline.report.inactiveReason).toMatch(expectedPattern)
      expect(offline.warning).toMatch(expectedPattern)
      expect(offline.warning).not.toContain('alice')
      expect(offline.warning).not.toContain('s3cr3t')
      expect(offline.text).toMatch(/Effective proxy:\s*direct \(environment proxy is not active/i)
      expect(offline.text).not.toContain('not a url')
      expect(offline.text).not.toContain('alice')
      expect(offline.text).not.toContain('s3cr3t')

      const statusField = daemonProxyStatusField({ mode: 'environment' }, env)
      expect(statusField?.proxyWarning).toMatch(/direct.*environment proxy is not active/i)
      expect(statusField?.proxyWarning).toMatch(expectedPattern)
      expect(statusField?.proxyWarning).not.toContain('alice')
      expect(statusField?.proxyWarning).not.toContain('s3cr3t')
      expect(JSON.stringify([offline, statusField])).not.toContain('p#ss')
    }

    // Off mode ignores invalid environment proxy variables.
    expect(daemonProxyStatusField({ mode: 'off' }, { HTTPS_PROXY: 'not a url' })).toBeUndefined()

    // Mixed valid + invalid environment variables keep the valid proxy and NO_PROXY while warning.
    const mixed = buildProxyReport(
      { mode: 'environment' },
      {
        HTTP_PROXY: 'http://127.0.0.1:7890',
        HTTPS_PROXY: 'http://bob:topsecret@127.0.0.1:3128/path',
        NO_PROXY: '.corp.local',
      },
      null,
      false,
      'linux',
    )
    expect(mixed.effectiveUrl).toBe('http://127.0.0.1:7890')
    expect(mixed.effectiveNoProxy).toBe('.corp.local,localhost,127.0.0.1,::1')
    expect(mixed.inactiveDirect).toBeUndefined()
    expect(mixed.warning).toContain('HTTPS_PROXY')
    expect(mixed.warning).toMatch(/path, query, or fragment/i)
    expect(mixed.warning).not.toContain('bob')
    expect(mixed.warning).not.toContain('topsecret')
  })

  it('extracts active ownRelay URL and merges it into daemon process proxy and install env', () => {
    expect(
      ownRelayBypassUrl({
        remote: {
          ownRelayEnabled: true,
          ownRelay: { url: 'https://relay.corp.internal:4443', pin: null },
        },
      }),
    ).toBe('https://relay.corp.internal:4443')
    expect(
      ownRelayBypassUrl({
        remote: {
          ownRelayEnabled: false,
          ownRelay: { url: 'https://relay.corp.internal:4443', pin: null },
        },
      }),
    ).toBeNull()

    const daemonEnv = applyDaemonProcessProxy(
      { mode: 'custom', url: 'http://127.0.0.1:7897', noProxy: '.corp.local' },
      { PATH: '/usr/bin' },
      'https://relay.corp.internal:4443',
      'linux',
    )
    expect(daemonEnv.NO_PROXY).toBe('.corp.local,localhost,127.0.0.1,::1,relay.corp.internal')
    expect(daemonEnv.no_proxy).toBe(daemonEnv.NO_PROXY)

    const installEnv = buildDaemonInstallEnv({
      baseEnv: { PATH: '/usr/bin' },
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7897', noProxy: '10.0.0.0/8' },
      platform: 'linux',
      checksums: 'abc  kettu-daemon-linux-x64.tar.gz\n',
      sources: ['https://download.kettu.sh'],
      ownRelayUrl: 'https://relay.corp.internal:4443',
    })
    expect(installEnv.overrides.NO_PROXY).toBe(
      '10.0.0.0/8,localhost,127.0.0.1,::1,relay.corp.internal',
    )
  })
})

describe('kettu proxy live control and offline settings.json execution (#5159)', () => {
  it('calls proxy.get and proxy.set over the control socket when the daemon is running', async () => {
    let current: ProxySettings = { mode: 'environment' }
    const env: NodeJS.ProcessEnv = { HTTPS_PROXY: 'http://127.0.0.1:7890' }
    const ownRelayUrl = 'https://relay.my-corp.net:4443'
    const { socketPath, dir } = await startProxyControl({
      'proxy.get': async () => buildProxyReport(current, env, ownRelayUrl, true, 'linux'),
      'proxy.set': async ({ proxy }) => {
        current = proxy
        return buildProxyReport(current, env, ownRelayUrl, true, 'linux')
      },
    })

    const initial = await runProxyCommand({
      socketPath,
      dataPath: dir,
      command: { kind: 'proxy-status' },
      env,
      platform: 'linux',
    })
    expect(initial.report.live).toBe(true)
    expect(initial.report.mode).toBe('environment')
    expect(initial.report.effectiveNoProxy).toContain('relay.my-corp.net')

    const updated = await runProxyCommand({
      socketPath,
      dataPath: dir,
      command: {
        kind: 'proxy-set',
        proxy: {
          mode: 'custom',
          url: 'http://user:hunter2@127.0.0.1:7897',
          noProxy: '.internal',
        },
      },
      env,
      platform: 'linux',
    })
    expect(current).toEqual({
      mode: 'custom',
      url: 'http://user:hunter2@127.0.0.1:7897',
      noProxy: '.internal',
    })
    expect(updated.text).toContain('applied live to the running daemon')
    expect(updated.text).not.toContain('hunter2')
    expect(updated.report.url).toBe('http://•••@127.0.0.1:7897')
    expect(updated.report.effectiveNoProxy).toBe(
      '.internal,localhost,127.0.0.1,::1,relay.my-corp.net',
    )

    const cleared = await runProxyCommand({
      socketPath,
      dataPath: dir,
      command: { kind: 'proxy-clear' },
      env,
      platform: 'linux',
    })
    expect(current).toEqual({ mode: 'environment' })
    expect(cleared.text).toContain('Cleared custom proxy settings')

    // Rejects invalid proxy payloads at the control socket validator.
    await expect(
      callControl(socketPath, 'proxy.set', {
        proxy: { mode: 'custom', url: 'socks5://u:p@127.0.0.1:1080', noProxy: '' },
      }),
    ).rejects.toThrow(ControlError)

    await expect(
      callControl(socketPath, 'proxy.set', {
        proxy: { mode: 'custom', url: 'http://127.0.0.1:18080/some/path', noProxy: '' },
      }),
    ).rejects.toThrow(/path, query, or fragment/i)

    await expect(
      callControl(socketPath, 'proxy.set', {
        proxy: { mode: 'custom', url: 'http://127.0.0.1:0', noProxy: '' },
      }),
    ).rejects.toThrow(/1 to 65535/i)

    // Strips a single trailing slash at the control socket validator.
    const trailingSlash = await callControl(socketPath, 'proxy.set', {
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7897/', noProxy: '' },
    })
    expect(current).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:7897',
      noProxy: '',
    })
    expect(trailingSlash.url).toBe('http://127.0.0.1:7897')
  })

  it('reads and writes settings.json offline when the daemon is not running', async () => {
    const dataDir = await makeTempDir('kettu-proxy-offline-')
    const socketPath = path.join(dataDir, 'missing.sock')

    // Seed an active ownRelay in settings.json.
    const seeded = await SettingsStore.load(dataDir)
    seeded.useOwnRelay({ url: 'https://relay.offline.local:4443', pin: null })
    await seeded.flush()

    const setRes = await runProxyCommand({
      socketPath,
      dataPath: dataDir,
      command: {
        kind: 'proxy-set',
        proxy: {
          mode: 'custom',
          url: 'http://bob:topsecret@127.0.0.1:7897',
          noProxy: '192.168.0.0/16',
        },
      },
      env: {},
      platform: 'linux',
    })
    expect(setRes.report.live).toBe(false)
    expect(setRes.text).toContain('daemon is not running')
    expect(setRes.text).not.toContain('topsecret')
    expect(setRes.report.effectiveNoProxy).toBe(
      '192.168.0.0/16,localhost,127.0.0.1,::1,relay.offline.local',
    )

    // Verify persisted JSON on disk.
    const saved = JSON.parse(await readFile(path.join(dataDir, 'settings.json'), 'utf8'))
    expect(saved.proxy).toEqual({
      mode: 'custom',
      url: 'http://bob:topsecret@127.0.0.1:7897',
      noProxy: '192.168.0.0/16',
    })

    // Offline status reflects persisted proxy + ownRelay bypass.
    const statusRes = await runProxyCommand({
      socketPath,
      dataPath: dataDir,
      command: { kind: 'proxy-status' },
      env: {},
      platform: 'linux',
    })
    expect(statusRes.report.mode).toBe('custom')
    expect(statusRes.report.url).toBe('http://•••@127.0.0.1:7897')
    expect(statusRes.report.ownRelayHost).toBe('relay.offline.local')

    // Offline off mode persists cleanly.
    const offRes = await runProxyCommand({
      socketPath,
      dataPath: dataDir,
      command: { kind: 'proxy-off' },
      env: { HTTPS_PROXY: 'http://env:8080' },
      platform: 'linux',
    })
    expect(offRes.report.mode).toBe('off')
    expect(offRes.report.effectiveUrl).toBeNull()

    // Offline clear resets back to environment.
    const clearRes = await runProxyCommand({
      socketPath,
      dataPath: dataDir,
      command: { kind: 'proxy-clear' },
      env: {},
      platform: 'linux',
    })
    expect(clearRes.report.mode).toBe('environment')
    const afterClear = JSON.parse(await readFile(path.join(dataDir, 'settings.json'), 'utf8'))
    expect(afterClear.proxy).toEqual({ mode: 'environment' })
  })

  it('rejects unsupported daemon proxy protocols offline without writing settings.json', async () => {
    const dataDir = await makeTempDir('kettu-proxy-offline-socks4-')
    const socketPath = path.join(dataDir, 'missing.sock')

    await expect(
      runProxyCommand({
        socketPath,
        dataPath: dataDir,
        command: {
          kind: 'proxy-set',
          proxy: { mode: 'custom', url: 'socks4://127.0.0.1:1080', noProxy: '' },
        },
        env: {},
        platform: 'linux',
      }),
    ).rejects.toMatchObject({
      name: 'ControlError',
      code: 'invalid_params',
      message: expect.stringMatching(/http.*https.*socks5/i),
    })

    expect(await readdir(dataDir)).toEqual([])
  })

  it('reports persisted unsupported custom proxy as inactive and connecting directly in both offline and live status', async () => {
    const dataDir = await makeTempDir('kettu-proxy-persisted-socks4-')
    await writeFile(
      path.join(dataDir, 'settings.json'),
      JSON.stringify({
        version: 1,
        proxy: { mode: 'custom', url: 'socks4://127.0.0.1:1080', noProxy: '.corp' },
      }),
      'utf8',
    )

    const offline = await runProxyCommand({
      socketPath: path.join(dataDir, 'missing.sock'),
      dataPath: dataDir,
      command: { kind: 'proxy-status' },
      env: {},
      platform: 'linux',
    })
    expect(offline.report.mode).toBe('custom')
    expect(offline.report.url).toBe('socks4://127.0.0.1:1080')
    expect(offline.report.effectiveUrl).toBeNull()
    expect(offline.report.effectiveNoProxy).toBeNull()
    expect(offline.report.inactiveDirect).toBe(true)
    expect(offline.warning).toMatch(/not supported|direct/i)
    expect(offline.text).toMatch(/Effective proxy:\s*direct/i)
    expect(offline.text).toMatch(/not be applied|not active/i)

    const liveReport = buildProxyReport(
      { mode: 'custom', url: 'socks4://127.0.0.1:1080', noProxy: '.corp' },
      {},
      null,
      true,
      'linux',
    )
    expect(liveReport.effectiveUrl).toBeNull()
    expect(liveReport.inactiveDirect).toBe(true)
    const liveFormatted = formatProxyReport(liveReport, 'status')
    expect(liveFormatted).toMatch(/Effective proxy:\s*direct/i)
    expect(liveFormatted).toMatch(/not active/i)

    const statusText = runningReport(
      {
        version: '0.1.0-test',
        pid: 1234,
        startedAt: Date.now(),
        stopping: false,
        dataPath: '/data',
        service: false,
        key: { storage: 'file', path: '/data/remote/identity.json', private: true },
        hosts: {
          agent: { state: 'ready', pid: 1235, restarts: 0 },
          terminal: { state: 'idle', pid: null, restarts: 0 },
          remote: { state: 'ready', pid: 1236, restarts: 0 },
        },
        connectedDevices: 0,
        direct: null,
        proxyWarning:
          'direct (configured proxy is not active: proxy.url protocol is not supported by the daemon; run "kettu proxy clear")',
      },
      'signed out',
    )
    expect(statusText).toContain('Proxy:')
    expect(statusText).toMatch(/direct.*not active/i)
  })

  it('refuses offline proxy writes without modifying settings.json when it comes from a newer version or is corrupt', async () => {
    const newerDir = await makeTempDir('kettu-proxy-newer-')
    const newerFile = path.join(newerDir, 'settings.json')
    const newerContent = JSON.stringify({ version: 999, proxy: { mode: 'off' } })
    await writeFile(newerFile, newerContent, 'utf8')

    for (const command of [
      { kind: 'proxy-clear' as const },
      { kind: 'proxy-off' as const },
      {
        kind: 'proxy-set' as const,
        proxy: { mode: 'custom' as const, url: 'http://127.0.0.1:8080', noProxy: '' },
      },
    ]) {
      await expect(
        runProxyCommand({
          socketPath: path.join(newerDir, 'missing.sock'),
          dataPath: newerDir,
          command,
          env: {},
          platform: 'linux',
        }),
      ).rejects.toThrow(/newer version/i)
      expect(await readFile(newerFile, 'utf8')).toBe(newerContent)
    }

    const corruptDir = await makeTempDir('kettu-proxy-corrupt-write-')
    const corruptFile = path.join(corruptDir, 'settings.json')
    await writeFile(corruptFile, '{not json', 'utf8')

    await expect(
      runProxyCommand({
        socketPath: path.join(corruptDir, 'missing.sock'),
        dataPath: corruptDir,
        command: { kind: 'proxy-off' },
        env: {},
        platform: 'linux',
      }),
    ).rejects.toThrow(/corrupt|invalid/i)
    expect(await readFile(corruptFile, 'utf8')).toBe('{not json')
    expect((await readdir(corruptDir)).filter((name) => name.includes('.corrupt-'))).toEqual([])

    const invalidModeDir = await makeTempDir('kettu-proxy-invalid-mode-write-')
    const invalidModeFile = path.join(invalidModeDir, 'settings.json')
    const invalidModeContent = JSON.stringify({ version: 1, proxy: { mode: 'bogus' } })
    await writeFile(invalidModeFile, invalidModeContent, 'utf8')

    await expect(
      runProxyCommand({
        socketPath: path.join(invalidModeDir, 'missing.sock'),
        dataPath: invalidModeDir,
        command: { kind: 'proxy-clear' },
        env: {},
        platform: 'linux',
      }),
    ).rejects.toThrow(/proxy\.mode|invalid/i)
    expect(await readFile(invalidModeFile, 'utf8')).toBe(invalidModeContent)
    expect((await readdir(invalidModeDir)).filter((name) => name.includes('.corrupt-'))).toEqual([])

    const dirCase = await makeTempDir('kettu-proxy-settings-dir-')
    const settingsDir = path.join(dirCase, 'settings.json')
    const marker = path.join(settingsDir, 'keep.txt')
    await mkdir(settingsDir, { recursive: true, mode: 0o700 })
    await writeFile(marker, 'preserve-dir', 'utf8')

    await expect(
      runProxyCommand({
        socketPath: path.join(dirCase, 'missing.sock'),
        dataPath: dirCase,
        command: {
          kind: 'proxy-set',
          proxy: { mode: 'custom', url: 'http://127.0.0.1:3128', noProxy: '' },
        },
        env: {},
        platform: 'linux',
      }),
    ).rejects.toThrow(/Could not read settings\.json|not saved/i)
    expect((await lstat(settingsDir)).isDirectory()).toBe(true)
    expect(await readFile(marker, 'utf8')).toBe('preserve-dir')

    const dirStatus = await runProxyCommand({
      socketPath: path.join(dirCase, 'missing.sock'),
      dataPath: dirCase,
      command: { kind: 'proxy-status' },
      env: {},
      platform: 'linux',
    })
    expect(dirStatus.exitCode).toBe(1)
    expect(dirStatus.warning).toMatch(/Could not read settings\.json/i)
    expect((await lstat(settingsDir)).isDirectory()).toBe(true)
    expect(await readFile(marker, 'utf8')).toBe('preserve-dir')

    const fallbackReport = buildLiveProxyReport(
      {
        get: () => DEFAULT_SETTINGS,
        unread: false,
        readOnly: false,
        cannotSaveReason: 'settings.json cannot be written; changes were not saved.',
      },
      {},
    )
    expect(fallbackReport.fallback).toBe(true)
    expect(fallbackReport.warning).toMatch(/cannot be written|not saved/i)
  })

  it('warns and exits non-zero on offline proxy status when settings.json is corrupt or has an invalid proxy mode', async () => {
    const corruptDir = await makeTempDir('kettu-proxy-status-corrupt-')
    const corruptFile = path.join(corruptDir, 'settings.json')
    await writeFile(corruptFile, '{not json', 'utf8')

    const corruptRes = await runProxyCommand({
      socketPath: path.join(corruptDir, 'missing.sock'),
      dataPath: corruptDir,
      command: { kind: 'proxy-status' },
      env: {},
      platform: 'linux',
    })
    expect(corruptRes.exitCode).toBe(1)
    expect(corruptRes.warning).toMatch(/settings\.json.*corrupt/i)
    expect(corruptRes.warning).toMatch(/fallback/i)
    expect(await readFile(corruptFile, 'utf8')).toBe('{not json')

    const invalidDir = await makeTempDir('kettu-proxy-status-invalid-')
    const invalidFile = path.join(invalidDir, 'settings.json')
    const invalidContent = JSON.stringify({ version: 1, proxy: { mode: 'bogus' } })
    await writeFile(invalidFile, invalidContent, 'utf8')

    const invalidRes = await runProxyCommand({
      socketPath: path.join(invalidDir, 'missing.sock'),
      dataPath: invalidDir,
      command: { kind: 'proxy-status' },
      env: {},
      platform: 'linux',
    })
    expect(invalidRes.exitCode).toBe(1)
    expect(invalidRes.warning).toMatch(/proxy\.mode/i)
    expect(invalidRes.warning).toMatch(/fallback/i)
    expect(await readFile(invalidFile, 'utf8')).toBe(invalidContent)

    const badUrlDir = await makeTempDir('kettu-proxy-status-bad-url-')
    const badUrlFile = path.join(badUrlDir, 'settings.json')
    const badUrlContent = JSON.stringify({
      version: 1,
      proxy: {
        mode: 'custom',
        url: 'http://' + 'alice:123#p#ss' + '@127.0.0.1:3128/path',
        noProxy: '',
      },
    })
    await writeFile(badUrlFile, badUrlContent, 'utf8')

    const badUrlRes = await runProxyCommand({
      socketPath: path.join(badUrlDir, 'missing.sock'),
      dataPath: badUrlDir,
      command: { kind: 'proxy-status' },
      env: {},
      platform: 'linux',
    })
    expect(badUrlRes.report.mode).toBe('custom')
    expect(badUrlRes.report.url).toBe('http://•••@127.0.0.1:3128/path')
    expect(badUrlRes.report.effectiveUrl).toBeNull()
    expect(badUrlRes.warning).toMatch(/proxy\.url|path, query, or fragment/i)
    expect(badUrlRes.warning).toMatch(/kettu proxy clear/i)
    expect(badUrlRes.warning).not.toContain('alice')
    expect(badUrlRes.warning).not.toContain('s3cr3t')
    expect(badUrlRes.warning).not.toContain('p#ss')
    expect(badUrlRes.text).toMatch(/direct/i)
    expect(badUrlRes.text).not.toContain('alice')
    expect(badUrlRes.text).not.toContain('s3cr3t')
    expect(badUrlRes.text).not.toContain('p#ss')
    expect(await readFile(badUrlFile, 'utf8')).toBe(badUrlContent)
  })

  it('handles concurrent multi-process offline writes without ENOENT or lost updates (#11162)', async () => {
    const workDir = await makeTempDir('kettu-proxy-multiproc-')
    const buildDir = path.join(workDir, 'bundle')
    const entryFile = path.join(workDir, 'worker.ts')
    const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
    const proxyCliPath = path.join(repoRoot, 'src/daemon/proxy-cli.ts')
    const settingsPath = path.join(repoRoot, 'src/main/settings.ts')

    await writeFile(
      entryFile,
      [
        `import { runProxyCommand } from ${JSON.stringify(proxyCliPath)}`,
        `import { SettingsStore } from ${JSON.stringify(settingsPath)}`,
        'const mode = process.argv[2]',
        'const dataDir = process.argv[3]!',
        'if (mode === "proxy") {',
        '  const url = process.argv[4]!',
        '  await runProxyCommand({',
        '    socketPath: `${dataDir}/missing.sock`,',
        '    dataPath: dataDir,',
        '    command: { kind: "proxy-set", proxy: { mode: "custom", url, noProxy: "" } },',
        '    env: {},',
        '    platform: process.platform,',
        '  })',
        '} else if (mode === "patch") {',
        '  const patch = JSON.parse(process.argv[4]!)',
        '  await SettingsStore.updateOnDisk(dataDir, patch)',
        '}',
      ].join('\n'),
      'utf8',
    )

    await build({
      root: repoRoot,
      configFile: false,
      logLevel: 'silent',
      resolve: {
        alias: [{ find: '@shared', replacement: path.join(repoRoot, 'src/shared') }],
      },
      ssr: {
        noExternal: true,
      },
      build: {
        outDir: buildDir,
        emptyOutDir: true,
        ssr: entryFile,
        rollupOptions: {
          output: { entryFileNames: 'worker.mjs', format: 'es' },
        },
      },
    })

    const workerBundle = path.join(buildDir, 'worker.mjs')
    const runWorker = (args: string[], dataDir: string, isolatedHome: string) =>
      new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [workerBundle, ...args], {
          env: {
            PATH: process.env.PATH ?? '',
            HOME: isolatedHome,
            KETTU_DAEMON_DATA: dataDir,
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        })
        let stderr = ''
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8')
        })
        child.on('error', reject)
        child.on('close', (code) => resolve({ code, stderr }))
      })

    // 1) 10 concurrent offline `proxy set` processes against the same isolated data dir.
    const proxyDataDir = path.join(workDir, 'proxy-data')
    const isolatedHome = path.join(workDir, 'home')
    const urls = Array.from({ length: 10 }, (_, i) => `http://127.0.0.1:${8201 + i}`)
    const proxyRuns = await Promise.all(
      urls.map((url) => runWorker(['proxy', proxyDataDir, url], proxyDataDir, isolatedHome)),
    )
    for (const run of proxyRuns) {
      expect(run.stderr).toBe('')
      expect(run.code).toBe(0)
    }
    const savedProxy = JSON.parse(await readFile(path.join(proxyDataDir, 'settings.json'), 'utf8'))
    expect(urls).toContain(savedProxy.proxy.url)
    const proxyEntries = await readdir(proxyDataDir)
    expect(proxyEntries.filter((n) => n.endsWith('.tmp') || n.endsWith('.lock'))).toEqual([])

    // 2) 6 concurrent processes updating disjoint settings sections must preserve every change.
    const mergeDataDir = path.join(workDir, 'merge-data')
    const patches = [
      { proxy: { mode: 'custom', url: 'http://127.0.0.1:8300', noProxy: '.local' } },
      { appearance: { theme: 'dark' } },
      { appearance: { zoom: 1.1 } },
      { remote: { name: 'concurrent-host' } },
      { general: { promptSuggestions: false } },
      { git: { backgroundFetch: false } },
    ]
    const patchRuns = await Promise.all(
      patches.map((patch) =>
        runWorker(['patch', mergeDataDir, JSON.stringify(patch)], mergeDataDir, isolatedHome),
      ),
    )
    for (const run of patchRuns) {
      expect(run.stderr).toBe('')
      expect(run.code).toBe(0)
    }
    const merged = JSON.parse(await readFile(path.join(mergeDataDir, 'settings.json'), 'utf8'))
    expect(merged.proxy).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:8300',
      noProxy: '.local',
    })
    expect(merged.appearance.theme).toBe('dark')
    expect(merged.appearance.zoom).toBe(1.1)
    expect(merged.remote.name).toBe('concurrent-host')
    expect(merged.general.promptSuggestions).toBe(false)
    expect(merged.git.backgroundFetch).toBe(false)
    const mergeEntries = await readdir(mergeDataDir)
    expect(mergeEntries.filter((n) => n.endsWith('.tmp') || n.endsWith('.lock'))).toEqual([])
  }, 30_000)
})
