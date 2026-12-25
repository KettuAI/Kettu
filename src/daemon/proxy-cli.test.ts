import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProxySettings } from '@shared/settings'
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
import { buildProxyReport, formatProxyReport, runProxyCommand } from './proxy-cli'
import { buildDaemonInstallEnv } from './remote-updater'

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
    expect(parseCommand(['proxy', 'set', 'socks5://user:pass@127.0.0.1:1080']).kind).toBe('usage')
    for (const bad of [
      'http://127.0.0.1:18080/some/path',
      'http://127.0.0.1:18080//',
      'http://127.0.0.1:18080?a=1',
      'http://127.0.0.1:18080#frag',
    ]) {
      const parsed = parseCommand(['proxy', 'set', bad])
      expect(parsed.kind).toBe('usage')
      if (parsed.kind === 'usage') expect(parsed.message).toMatch(/path|query|fragment/i)
    }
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
})
