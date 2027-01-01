import { chmod, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DiagnosticsBundle, SessionSummary } from '../agent-host'
import { parseReportRequest, ReportRequestError, type ReportExtra } from '../report'
import { DEFAULT_SETTINGS, type SettingsFile } from '../settings'
import {
  agentForReport,
  buildReportFiles,
  settingsForReport,
  settingsPatchForLog,
  writeReport,
  type ReportParts,
} from './report-bundle'
import { createRedactor } from './redact'

const NOW = Date.parse('2026-11-07T12:00:00.000Z')
const KEY = 'sk-ant-api03-abcdefghijklmnopqrstuv'
const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function folder(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-report-test-'))
  dirs.push(dir)
  return dir
}

function line(minutesAgo: number, message: string): string {
  const time = new Date(NOW - minutesAgo * 60_000).toISOString()
  return JSON.stringify({ time, level: 'info', process: 'agent-host', source: 'test', message })
}

const session = {
  id: 's1',
  agentId: 'claude-code',
  title: 'Fix the login page of acme-secret-project',
  projectPath: '/Users/ann/work/acme',
  description: 'about the acme deal',
  branch: 'feat/acme',
  pr: null,
  scratch: false,
  status: 'idle',
  attention: null,
  permissionCount: 0,
  createdAt: NOW - 1000,
  updatedAt: NOW,
  parentId: null,
  origin: null,
  missing: false,
  model: null,
  archivedAt: null,
} as unknown as SessionSummary

const host = {
  createdAt: NOW,
  appVersion: '0.0.25',
  platform: 'darwin',
  environment: { PATH: '/Users/ann/bin:/usr/bin', SHELL: '/bin/zsh', node: '24.0.0' },
  environmentInfo: {},
  agents: [
    {
      status: { id: 'claude-code' },
      capabilities: {},
      traffic: [{ at: NOW, direction: 'out', message: { prompt: 'deploy with my key' } }],
      stderr: '',
      events: [],
      adapter: null,
    },
  ],
  sessions: [session],
  log: [],
} as unknown as DiagnosticsBundle

const settings: SettingsFile = {
  ...structuredClone(DEFAULT_SETTINGS),
  agents: {
    'claude-code': {
      enabled: true,
      name: 'Ann Private Claude',
      binaryPath: '/usr/local/bin/claude',
    },
  },
  proxy: { mode: 'custom', url: 'http://ann:pa55word@proxy.example.com:8080', noProxy: '' },
  addedAgents: [
    { id: 'claude-code~work', name: 'Ann at Acme', configDir: '/Users/ann/.acme', created: true },
  ],
  thread: {
    ...DEFAULT_SETTINGS.thread,
    alwaysOpenIn: { 'https://bank.example.com': 'browser' },
  },
  remote: {
    ...DEFAULT_SETTINGS.remote,
    name: "Ann's MacBook",
    direct: {
      enabled: true,
      web: false,
      port: 60021,
      addresses: [{ host: 'home.example.com', port: 60021 }],
    },
    ownRelay: { url: 'https://relay.ann-lee.dev', pin: null },
  },
} as SettingsFile

async function parts(extras: ReportExtra[]): Promise<ReportParts> {
  const logDir = await folder()
  await writeFile(
    path.join(logDir, 'agent-host.log'),
    [line(90, 'before the range'), line(5, `started in /Users/ann/work with ${KEY}`)].join('\n'),
  )
  await writeFile(path.join(logDir, 'verbose-agent-host.log'), `${line(5, 'a whole prompt')}\n`)
  const crashDir = await folder()
  await writeFile(path.join(crashDir, 'one.dmp'), 'MDMP')
  // Written within the range, whatever the clock says now.
  const written = new Date(NOW - 5 * 60_000)
  for (const file of ['agent-host.log', 'verbose-agent-host.log']) {
    await utimes(path.join(logDir, file), written, written)
  }
  await utimes(path.join(crashDir, 'one.dmp'), written, written)
  return {
    request: {
      description: `It froze, my key is ${KEY}`,
      range: { kind: 'hour' },
      extras,
      context: null,
    },
    now: NOW,
    parent: { app: { version: '0.0.25' } },
    settings,
    host,
    logDir,
    crashDir,
    screenshot: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    redact: createRedactor({ home: '/Users/ann', platform: 'darwin' }),
  }
}

function text(files: Map<string, string | Uint8Array>): string {
  return [...files.values()].filter((value) => typeof value === 'string').join('\n')
}

describe('buildReportFiles', () => {
  it('holds the facts and the range of the logs, and nothing chosen when nothing is', async () => {
    const files = await buildReportFiles(await parts([]))
    expect([...files.keys()].sort()).toEqual([
      'agents.json',
      'host-log.json',
      'logs/agent-host.log',
      'report.json',
      'sessions.json',
      'settings.json',
    ])
    const log = files.get('logs/agent-host.log') as string
    expect(log).toContain('started in')
    expect(log).not.toContain('before the range')
  })

  it('masks keys and the home folder in every text file, the description too', async () => {
    const files = await buildReportFiles(
      await parts(['titles', 'messages', 'verbose', 'dumps', 'screenshot']),
    )
    const all = text(files)
    expect(all).not.toContain('sk-ant-')
    expect(all).not.toContain('/Users/ann')
    expect(files.get('logs/agent-host.log')).toContain('~/work')
  })

  it('leaves out titles, projects and branches unless they are chosen', async () => {
    const without = JSON.parse(
      (await buildReportFiles(await parts([]))).get('sessions.json') as string,
    )
    expect(without[0]).not.toHaveProperty('title')
    expect(without[0]).not.toHaveProperty('projectPath')
    expect(without[0]).not.toHaveProperty('description')
    expect(without[0]).not.toHaveProperty('branch')
    expect(JSON.stringify(without)).not.toContain('acme')
    const titled = (await buildReportFiles(await parts(['titles']))).get('sessions.json') as string
    expect(titled).toContain('acme-secret-project')
  })

  it('adds messages, the detailed records, dumps and the screenshot only when chosen', async () => {
    const chosen = await buildReportFiles(
      await parts(['messages', 'verbose', 'dumps', 'screenshot']),
    )
    expect(chosen.get('messages/claude-code.json')).toContain('deploy with my key')
    expect(chosen.get('logs/verbose-agent-host.log')).toContain('a whole prompt')
    expect(chosen.get('crash/one.dmp')).toBeInstanceOf(Uint8Array)
    expect(chosen.get('screenshot.png')).toBeInstanceOf(Uint8Array)
    const none = await buildReportFiles(await parts(['titles']))
    expect(text(none)).not.toContain('deploy with my key')
    expect(text(none)).not.toContain('a whole prompt')
    expect([...none.keys()].some((name) => /^(messages|crash)\/|screenshot/.test(name))).toBe(false)
  })
})

describe('buildReportFiles and MCP servers', () => {
  it("writes each server instance's stderr as a log of its own, masked like the rest", async () => {
    const base = await parts([])
    const files = await buildReportFiles({
      ...base,
      host: {
        ...host,
        mcpLogs: [
          {
            instance: 'i3',
            serverId: 'manual:files',
            server: 'files',
            sessionId: 's1',
            folder: '~/work',
            running: true,
            text: `listening in /Users/ann/work, key ${KEY}\n`,
          },
          {
            instance: 'i4',
            serverId: 'manual:files',
            server: 'files',
            sessionId: null,
            folder: '~',
            running: false,
            text: '',
          },
        ],
      },
    })
    const log = files.get('mcp/files-i3.log') as string
    expect(log).toContain('listening in ~/work')
    expect(log).not.toContain('sk-ant-')
    expect(files.has('mcp/files-i4.log')).toBe(false)
  })
})

describe('buildReportFiles and personal details', () => {
  const EMAIL = 'ann.lee@example.com'
  const at = (minutesAgo: number): number => NOW - minutesAgo * 60_000

  function action(minutesAgo: number, message: string, data: unknown): string {
    const time = new Date(at(minutesAgo)).toISOString()
    return JSON.stringify({ time, level: 'info', process: 'main', source: 'action', message, data })
  }

  async function personalParts(extras: ReportExtra[]): Promise<ReportParts> {
    const base = await parts(extras)
    const agent = host.agents[0]!
    base.host = {
      ...host,
      agents: [
        {
          ...agent,
          status: {
            id: 'claude-code',
            name: 'Claude Code',
            harnessName: 'Claude Code',
            isDefault: true,
            state: 'ready',
            account: { kind: 'account', label: 'Claude Max', email: EMAIL, tier: '5x' },
            detail: `Signed in as ${EMAIL.toUpperCase()}`,
          },
        },
        {
          ...agent,
          status: {
            id: 'claude-code~work',
            name: 'Ann at Acme',
            isDefault: false,
            state: 'ready',
            account: null,
            providers: [
              {
                id: 'openai',
                name: 'OpenAI',
                accounts: [{ id: 'c1', label: EMAIL, method: 'oauth', needsAuth: false }],
              },
            ],
          },
        },
      ],
      log: [
        { at: at(90), level: 'warn', message: 'host entry before the range' },
        { at: at(5), level: 'error', message: `quota read failed for ${EMAIL}` },
      ],
    } as unknown as DiagnosticsBundle
    await writeFile(
      path.join(base.logDir!, 'main.log'),
      [
        action(5, 'settings.update', {
          patch: {
            remote: {
              name: "Ann's MacBook",
              direct: { addresses: [{ host: 'home.example.com', port: 60021 }] },
            },
            thread: {
              alwaysOpenIn: { 'bank.example.com': 'browser' },
              autoLoadImagesFrom: ['photos.example.com'],
            },
            appearance: { theme: 'dark' },
          },
        }),
        action(4, 'settings.update', {
          patch: {
            addedAgents: [{ id: 'claude-code~work', name: 'Ann at Acme', configDir: '/tmp/x' }],
            proxy: { mode: 'custom', url: 'http://ann:pa55word@proxy.example.com:8080' },
          },
          by: 'agent',
        }),
        action(3, 'view.settings', {
          section: 'memory',
          item: 'p/notes/%2FUsers%2Fann%2Fwork%2Facme',
        }),
      ].join('\n'),
    )
    const written = new Date(at(3))
    await utimes(path.join(base.logDir!, 'main.log'), written, written)
    return base
  }

  /** The files whose bytes hold `needle`, binary ones included. */
  function holding(files: Map<string, string | Uint8Array>, needle: string): string[] {
    const wanted = needle.toLowerCase()
    return [...files]
      .filter(([, content]) => Buffer.from(content).toString('utf8').toLowerCase().includes(wanted))
      .map(([name]) => name)
  }

  it('holds no email, home folder, personal setting value or entry outside the range', async () => {
    for (const extras of [[], ['messages', 'verbose', 'dumps', 'screenshot']] as ReportExtra[][]) {
      const files = await buildReportFiles(await personalParts(extras))
      for (const leaked of [
        EMAIL,
        '/Users/ann',
        '%2FUsers%2Fann',
        "Ann's MacBook",
        'Ann at Acme',
        'home.example.com',
        'bank.example.com',
        'pa55word',
        'host entry before the range',
      ]) {
        expect(holding(files, leaked), leaked).toEqual([])
      }
    }
  })

  it('keeps what a maintainer needs to tell what happened', async () => {
    const files = await buildReportFiles(await personalParts([]))
    const agents = JSON.parse(files.get('agents.json') as string)
    expect(agents[0].status.account).toEqual({
      kind: 'account',
      label: 'Claude Max',
      email: '<email>',
      tier: '5x',
    })
    expect(agents[0].status.name).toBe('Claude Code')
    expect(agents[1].status.id).toBe('claude-code~work')
    expect(agents[1].status.providers[0].accounts[0].label).toBe('<email>')
    const hostLog = JSON.parse(files.get('host-log.json') as string)
    expect(hostLog).toEqual([
      { at: at(5), level: 'error', message: 'quota read failed for <email>' },
    ])
    const main = (files.get('logs/main.log') as string)
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(main[0].data.patch.appearance).toEqual({ theme: 'dark' })
    expect(main[0].data.patch.remote.name).toBe('<set>')
    expect(main[0].data.patch.thread).toEqual({
      alwaysOpenIn: { count: 1 },
      autoLoadImagesFrom: { count: 1 },
    })
    expect(main[1].data.patch.proxy.url).toBe('http://<redacted>@proxy.example.com:8080')
    expect(main[1].data.by).toBe('agent')
    expect(main[2].data.item).toBe('p/notes/~%2Fwork%2Facme')
  })
})

describe('settingsForReport', () => {
  it('drops who the user is and where they go, and keeps how things are set up', () => {
    const shown = JSON.stringify(settingsForReport(settings))
    for (const kept of [
      'pa55word',
      'ann:',
      'Ann at Acme',
      'Ann Private Claude',
      "Ann's MacBook",
      'bank.example.com',
    ]) {
      expect(shown).not.toContain(kept)
    }
    expect(shown).not.toContain('home.example.com')
    expect(shown).not.toContain('ann-lee.dev')
    expect(shown).toContain('proxy.example.com:8080')
    expect(shown).toContain('/Users/ann/.acme')
    expect(shown).toContain('/usr/local/bin/claude')
  })

  it('leaves out the address, name, id and pin of every own relay', async () => {
    const pin = 'q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA'
    const remote = {
      ownRelays: [
        {
          id: 'relay-ann-lee-dev',
          name: 'Ann home relay',
          url: 'https://relay.ann-lee.dev',
          pin,
          enabled: true,
        },
        { id: 'default', name: null, url: 'https://203.0.113.7:7443', pin: null, enabled: false },
      ],
      ownRelay: { url: 'https://relay.ann-lee.dev', pin },
      relayOrder: ['official', 'own:relay-ann-lee-dev', 'own:default', 'community'],
      webhookRelayId: 'relay-ann-lee-dev',
      relayPreference: 'own:https://relay.ann-lee.dev',
    }
    const base = await parts([])
    base.settings = { ...settings, remote: { ...settings.remote, ...remote } }
    const time = new Date(NOW - 60_000).toISOString()
    const record = {
      time,
      source: 'action',
      message: 'settings.update',
      data: { patch: { remote } },
    }
    const log = path.join(base.logDir!, 'main.log')
    await writeFile(log, JSON.stringify(record))
    await utimes(log, new Date(NOW), new Date(NOW))

    const files = await buildReportFiles(base)
    const all = text(files)
    for (const leaked of ['ann-lee', 'Ann home relay', '203.0.113.7', pin]) {
      expect(all).not.toContain(leaked)
    }
    const shown = {
      ownRelays: { count: 2 },
      ownRelay: { url: '<set>', pin: '<set>' },
      relayOrder: ['official', 'own:<set>', 'own:<set>', 'community'],
      webhookRelayId: '<set>',
      relayPreference: 'own:<set>',
    }
    expect(JSON.parse(files.get('settings.json') as string).remote).toMatchObject(shown)
    expect(JSON.parse(files.get('logs/main.log') as string).data.patch.remote).toEqual(shown)
    expect(settingsForReport({ remote: { relayPreference: 'official:hk-1' } })).toEqual({
      remote: { relayPreference: 'official:hk-1' },
    })
  })

  it('masks every own relay in all log text and keeps the records whole', async () => {
    const pin = 'q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA'
    const base = await parts(['messages', 'verbose'])
    base.settings = {
      ...settings,
      remote: {
        ...settings.remote,
        ownRelays: [
          {
            id: 'relay-ann-lee-dev',
            name: 'Ann "home" relay',
            url: 'https://relay.ann-lee.dev:7443',
            pin,
            enabled: true,
          },
          // A name that is an ordinary word, and one of a record's own.
          { id: 'default', name: 'info', url: 'https://[fd00::7]', pin: null, enabled: false },
          { id: 'nas', name: null, url: 'http://nas:8080', pin: null, enabled: false },
        ],
        ownRelay: { url: 'https://relay.ann-lee.dev:7443', pin },
      },
    }
    const messages = [
      'Added relay at https://relay.ann-lee.dev:7443',
      'getaddrinfo ENOTFOUND RELAY.ann-lee.dev',
      'wss://relay.ann-lee.dev:7443/v1/host closed',
      `Failed to delete synced own-relay key "relay-ann-lee-dev", pin ${pin}`,
      'Checked Ann "home" relay, then {"name":"Ann \\"home\\" relay"}',
      'connect ECONNREFUSED fd00::7:443 and http://nas:8080',
    ]
    const at = NOW - 60_000
    const main = path.join(base.logDir!, 'main.log')
    const verbose = path.join(base.logDir!, 'verbose-main.log')
    const records = [
      ...messages.map((message) => line(1, message)),
      JSON.stringify({
        time: new Date(at).toISOString(),
        level: 'info',
        message: 'the default of nasty information',
        data: { keys: { 'relay-ann-lee-dev': 'https://relay.ann-lee.dev:7443' } },
      }),
      '    at https://relay.ann-lee.dev:7443 (a line that is no record)',
    ].join('\n')
    for (const file of [main, verbose]) {
      await writeFile(file, records)
      await utimes(file, new Date(NOW), new Date(NOW))
    }
    base.host = {
      ...host,
      agents: [
        {
          ...host.agents[0]!,
          traffic: [{ at, direction: 'out', message: { text: messages[0] } }],
          stderr: messages[1],
        },
      ],
      log: messages.map((message) => ({ at, level: 'info', message, data: { message } })),
      mcpLogs: [{ instance: 'i1', server: 'files', text: messages.join('\n') }],
    } as unknown as DiagnosticsBundle

    const files = await buildReportFiles(base)
    const all = text(files)
    for (const leaked of ['ann-lee', 'Ann \\"home', 'Ann "home', 'fd00::7', '//nas', pin]) {
      expect(all.toLowerCase(), leaked).not.toContain(leaked.toLowerCase())
    }
    const kept = (files.get('logs/main.log') as string).trimEnd().split('\n')
    const parsed = kept.slice(0, -1).map((entry) => JSON.parse(entry))
    expect(parsed[0]).toMatchObject({ level: 'info', message: 'Added relay at <relay>' })
    expect(parsed.at(-1)).toMatchObject({
      level: 'info',
      message: 'the default of nasty information',
      data: { keys: { '<relay>': '<relay>' } },
    })
    expect(JSON.parse(files.get('host-log.json') as string)[0]).toMatchObject({ at, level: 'info' })
  })

  it('writes a settings change to the log without the own relays it refers to', () => {
    const remote = {
      relayPreference: 'own:https://relay.ann-lee.dev',
      relayOrder: ['own:relay-ann-lee-dev', 'official'],
      webhookRelayId: 'relay-ann-lee-dev',
      terminal: true,
    }
    expect(settingsPatchForLog({ appearance: { theme: 'dark' }, remote })).toEqual({
      appearance: { theme: 'dark' },
      remote: {
        relayPreference: 'own:<set>',
        relayOrder: ['own:<set>', 'official'],
        webhookRelayId: '<set>',
        terminal: true,
      },
    })
  })

  it('redacts renamed default agent names in agentForReport while keeping unchanged harness names', () => {
    const baseAgent = host.agents[0]!
    const renamed = agentForReport({
      ...baseAgent,
      status: {
        ...baseAgent.status,
        id: 'claude-code',
        name: 'Ann Private Claude',
        harnessName: 'Claude Code',
        isDefault: true,
      },
    } as never) as { status: { name: string } }
    expect(renamed.status.name).toBe('<set>')

    const unchanged = agentForReport({
      ...baseAgent,
      status: {
        ...baseAgent.status,
        id: 'claude-code',
        name: 'Claude Code',
        harnessName: 'Claude Code',
        isDefault: true,
      },
    } as never) as { status: { name: string } }
    expect(unchanged.status.name).toBe('Claude Code')
  })

  it('redacts proxy credentials in per-agent agentProxies and browser.proxy', () => {
    const redacted = settingsForReport({
      ...settings,
      browser: {
        ...settings.browser,
        proxy: {
          mode: 'custom',
          url: 'http://bob:b0bsecret@browser-proxy.example.com:8899',
          noProxy: '.internal',
        },
      },
      agentProxies: {
        'claude-code': {
          mode: 'custom',
          url: 'http://alice:supersecret@agent-proxy.example.com:8080',
          noProxy: '.corp',
        },
        deepseek: { mode: 'direct' },
        'antigravity~work': {
          mode: 'custom',
          url: 'socks5://127.0.0.1:1080',
          noProxy: '',
        },
      },
    }) as SettingsFile
    const shown = JSON.stringify(redacted)
    expect(shown).not.toContain('supersecret')
    expect(shown).not.toContain('b0bsecret')
    expect(redacted.browser.proxy).toEqual({
      mode: 'custom',
      url: 'http://<redacted>@browser-proxy.example.com:8899',
      noProxy: '.internal',
    })
    expect(redacted.agentProxies).toEqual({
      'claude-code': {
        mode: 'custom',
        url: 'http://<redacted>@agent-proxy.example.com:8080',
        noProxy: '.corp',
      },
      deepseek: { mode: 'direct' },
      'antigravity~work': {
        mode: 'custom',
        url: 'socks5://127.0.0.1:1080',
        noProxy: '',
      },
    })
  })
})

describe('parseReportRequest', () => {
  const valid = { description: ' It froze ', range: { kind: 'today' }, extras: ['verbose'] }

  it('keeps a valid request, trimmed, with each extra once', () => {
    expect(parseReportRequest({ ...valid, extras: ['verbose', 'verbose'], context: null })).toEqual(
      {
        description: 'It froze',
        range: { kind: 'today' },
        extras: ['verbose'],
        context: null,
      },
    )
  })

  it('refuses what the dialog never sends', () => {
    const bad: unknown[] = [
      null,
      { ...valid, description: '   ' },
      { ...valid, description: 'x'.repeat(10_001) },
      { ...valid, extras: ['passwords'] },
      { ...valid, extras: 'verbose' },
      { ...valid, range: { kind: 'week' } },
      { ...valid, range: { kind: 'span', from: NOW, to: NOW + 3 * 24 * 3_600_000 } },
      { ...valid, range: { kind: 'span', from: NOW, to: NOW - 1 } },
      { ...valid, context: { sessionId: 7 } },
      { ...valid, context: { error: 'e'.repeat(4_001) } },
    ]
    for (const value of bad) expect(() => parseReportRequest(value)).toThrow(ReportRequestError)
  })
})

describe('writeReport permissions', () => {
  it.skipIf(process.platform === 'win32')(
    'creates the reports folder as 0700 and the zip as 0600 without changing its parent folder',
    async () => {
      const root = await folder()
      const parent = path.join(root, 'parent')
      await mkdir(parent, { mode: 0o755 })
      await chmod(parent, 0o755)
      const reportsDir = path.join(parent, 'reports')

      const built = await writeReport(await parts([]), reportsDir)
      expect(built.ok).toBe(true)
      if (!built.ok) return
      expect((await stat(parent)).mode & 0o777).toBe(0o755)
      expect((await stat(reportsDir)).mode & 0o777).toBe(0o700)
      expect((await stat(built.file)).mode & 0o777).toBe(0o600)
    },
  )

  it('includes in-range perf logs and generates perf-summary.json in report bundles', async () => {
    const base = await parts([])
    const perfFile = path.join(base.logDir!, 'perf-agent-host.log')
    const oldTs = new Date(NOW - 3 * 3_600_000).toISOString()
    const inTs = new Date(NOW - 5 * 60_000).toISOString()
    const lines = [
      JSON.stringify({
        time: oldTs,
        mono: 100,
        process: 'agent-host',
        cat: 'rpc.slow',
        method: 'stale.op',
        ms: 999,
      }),
      JSON.stringify({
        time: inTs,
        mono: 200,
        process: 'agent-host',
        cat: 'rpc.slow',
        method: 'sessions.open',
        client: 'window',
        ms: 620,
      }),
    ].join('\n')
    await writeFile(perfFile, `${lines}\n`)
    await utimes(perfFile, new Date(NOW), new Date(NOW))

    const files = await buildReportFiles(base)
    const rawPerf = files.get('logs/perf-agent-host.log') as string
    expect(rawPerf).toContain('sessions.open')
    expect(rawPerf).not.toContain('stale.op')

    const summaryRaw = files.get('perf-summary.json') as string
    expect(summaryRaw).toBeDefined()
    const summary = JSON.parse(summaryRaw) as {
      recordCount: number
      hotPaths: { rpc: { key: string; maxMs: number }[] }
    }
    expect(summary.recordCount).toBe(1)
    expect(summary.hotPaths.rpc[0]).toMatchObject({ key: 'sessions.open', maxMs: 620 })
  })
})
