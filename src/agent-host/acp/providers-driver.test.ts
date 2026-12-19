import type { ChildProcess } from 'node:child_process'
import { lstat, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentAccount } from '@shared/agent-host'
import type { ModelProvider, ProviderProtocol } from '@shared/providers'
import type { HarnessId } from '@shared/thread'
import { CODEBUDDY } from '../agents/codebuddy'
import { CODEWHALE } from '../agents/codewhale'
import { CROW_CLI } from '../agents/crow-cli'
import { DIMCODE } from '../agents/dimcode'
import { FAST_AGENT } from '../agents/fast-agent'
import { GOOSE } from '../agents/goose'
import { JUNIE } from '../agents/junie'
import { KIMCHI } from '../agents/kimchi'
import { MINION } from '../agents/minion'
import { MISTRAL_VIBE } from '../agents/mistral-vibe'
import { MUSE } from '../agents/muse'
import { OMP } from '../agents/omp'
import { COPILOT } from '../agents/copilot'
import { QWEN } from '../agents/qwen'
import { STAKPAK } from '../agents/stakpak'
import { DROID } from '../agents/droid'
import { GROK } from '../agents/grok'
import { HERMES } from '../agents/hermes'
import { KIMI } from '../agents/kimi'
import { MINIMAX } from '../agents/minimax'
import { TRAE } from '../agents/trae'
import { POOLSIDE } from '../agents/poolside'
import { QODER } from '../agents/qoder'
import { QODER_CN } from '../agents/qoder-cn'
import { VTCODE } from '../agents/vtcode'
import type { AgentDefinition, LaunchSpec } from '../catalog'
import type { AgentConnection } from '../connection'
import type { HostedContext, HostedDriver, HostedSpawnOptions } from '../driver'
import { buildAcpProviderLaunch } from '../providers/acp-launch'
import { buildSessionProviderLaunch } from '../providers/adapters'
import { ACP_FOLDERS_DRIVER, ACP_PROVIDERS_DRIVER } from './driver'

interface Rpc {
  id?: number | string
  method?: string
  params?: Record<string, unknown>
}

interface Spawned {
  options: HostedSpawnOptions
  /** Ends the fake process, as its death does. */
  end(): void
}

const dirs: string[] = []
const connections: AgentConnection[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-providers-driver-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const connection of connections.splice(0)) connection.close()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** An ACP agent over a pair of streams, which answers what a session needs to open. */
function fakeProcess(
  announce: string,
  nextSessionId: () => string,
): { child: ChildProcess; end(): void } {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let buffer = ''
  let currentModel = 'default'
  const modelConfig = (value: string) => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: value,
      options: [{ value, name: value }],
    },
  ]
  const send = (message: unknown): void => {
    stdout.write(`${JSON.stringify(message)}\n`)
  }
  stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      if (!line.trim()) continue
      const message = JSON.parse(line) as Rpc
      if (message.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'fake', version: '1.0.0' },
            agentCapabilities: {},
            authMethods: [],
          },
        })
        send({
          jsonrpc: '2.0',
          method: '_auth/status_update',
          params: { authStatus: { kind: 'api_key', label: announce } },
        })
      } else if (message.method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: { sessionId: nextSessionId(), configOptions: modelConfig(currentModel) },
        })
      } else if (message.method === 'session/set_config_option') {
        currentModel = String(message.params?.value ?? currentModel)
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: { configOptions: modelConfig(currentModel) },
        })
      } else if (message.id !== undefined) {
        send({ jsonrpc: '2.0', id: message.id, result: {} })
      }
    }
  })
  stdin.on('end', () => stdout.end())
  return {
    child: { stdin, stdout, pid: 4000 } as unknown as ChildProcess,
    end: () => stdout.end(),
  }
}

function setup(
  def: AgentDefinition,
  options: {
    providerRuns?: string
    specEnv?: Record<string, string>
    driver?: HostedDriver
  } = {},
) {
  const spawned: Spawned[] = []
  const accounts: string[] = []
  let sessions = 0
  const nextSessionId = () => `session-${++sessions}`
  const spec: LaunchSpec = {
    command: '/opt/agent/bin/agent',
    args: ['acp', '-x'],
    env: options.specEnv ?? {},
    shell: false,
    display: { command: 'agent', args: ['acp', '-x'], env: {} },
  }
  const context: HostedContext = {
    def,
    hooks: {
      traffic: () => {},
      account: (account: AgentAccount) => accounts.push(account.label),
      ignored: () => {},
      log: () => {},
    },
    spec,
    env: { PATH: '/usr/bin', HOME: '/home/user', OPENAI_API_KEY: 'sk-users-own' },
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    ...(options.providerRuns ? { providerRuns: options.providerRuns } : {}),
    spawn: (spawnOptions) => {
      const fake = fakeProcess(spawned.length === 0 ? 'official' : 'provider', nextSessionId)
      spawnOptions.signal?.addEventListener('abort', () => fake.end(), { once: true })
      spawned.push({ options: spawnOptions, end: fake.end })
      return fake.child
    },
  }
  const connection = (options.driver ?? ACP_PROVIDERS_DRIVER).connect(context)
  connections.push(connection)
  return { connection, spawned, accounts, spec }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20))

async function until(done: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await done()) return
    await settle()
  }
  throw new Error('timed out')
}

describe('ACP_PROVIDERS_DRIVER', () => {
  it('runs a session on the own account of the user on the one process, with nothing of a provider', async () => {
    const { connection, spawned, spec } = setup(FAST_AGENT, {
      specEnv: { FAST_AGENT_MODEL: 'codexplan' },
    })
    await connection.initialize('1.0.0')
    await connection.newSession('/work', { projectTrusted: true })
    await connection.newSession('/other')

    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.options.args).toEqual(spec.args)
    expect(spawned[0]!.options.cwd).toBeUndefined()
    expect(spawned[0]!.options.env).toMatchObject({
      FAST_AGENT_MODEL: 'codexplan',
      OPENAI_API_KEY: 'sk-users-own',
    })
  })

  it('starts a process in the folder of the session for a provider, whose settings win over the catalog', async () => {
    const root = path.join(await tempDir(), 'runs')
    const { connection, spawned, spec } = setup(FAST_AGENT, {
      providerRuns: root,
      specEnv: { FAST_AGENT_MODEL: 'codexplan' },
    })
    await connection.initialize('1.0.0')
    const launch = buildAcpProviderLaunch({
      harnessId: 'fast-agent',
      protocol: 'chat',
      baseUrl: 'https://api.example.com/v1',
      token: 'sk-provider-secret',
      model: 'example-model',
      headers: { 'X-Tenant': 'acme' },
      modelIds: [],
      maxOutputTokens: null,
      contextWindow: null,
    })!

    const { sessionId } = await connection.newSession('/work', { providerLaunch: launch })

    expect(spawned).toHaveLength(2)
    const own = spawned[1]!.options
    expect(own.cwd).toBe('/work')
    expect(own.env).toMatchObject({
      PATH: '/usr/bin',
      FAST_AGENT_MODEL: 'generic.example-model',
      GENERIC_API_KEY: 'sk-provider-secret',
    })
    expect(own.args.slice(0, spec.args.length)).toEqual(spec.args)
    expect(own.args.slice(spec.args.length, -1)).toEqual(['--config-path'])
    const file = own.args.at(-1)!
    expect(path.basename(file)).toBe('fastagent.config.yaml')
    expect(file.startsWith(root)).toBe(true)
    expect(own.args.join(' ')).not.toContain('sk-provider-secret')
    const written = await readFile(file, 'utf8')
    expect(written).toContain('base_url: "https://api.example.com/v1"')
    expect(written).not.toContain('sk-provider-secret')
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600)
      expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700)
    }

    // The folder goes when the session lets its process go.
    await connection.closeSession(sessionId)
    await until(async () => (await readdir(root)).length === 0)
    expect(own.signal?.aborted).toBe(true)
  })

  it('releases the provider process and private run folder on removeHidden() and isolates unexpected exit', async () => {
    const root = path.join(await tempDir(), 'runs')
    const { connection, spawned } = setup(FAST_AGENT, {
      providerRuns: root,
    })
    await connection.initialize('1.0.0')
    const launch = buildAcpProviderLaunch({
      harnessId: 'fast-agent',
      protocol: 'chat',
      baseUrl: 'https://api.example.com/v1',
      token: 'sk-provider-secret',
      model: 'example-model',
      headers: {},
      modelIds: [],
      maxOutputTokens: null,
      contextWindow: null,
    })!

    const active = await connection.newSession('/work')
    const hidden = await connection.newSession('/work', {
      hidden: 'titles',
      providerLaunch: launch,
    })
    expect(spawned).toHaveLength(2)
    expect(await readdir(root)).toHaveLength(1)

    await connection.removeHidden(hidden.sessionId, () => {})
    await until(async () => (await readdir(root)).length === 0)
    expect(spawned[1]!.options.signal?.aborted).toBe(true)
    expect(connection.isClosed).toBe(false)

    // An unexpected exit of another provider process cleans up its private run folder without closing the shared process.
    const doomed = await connection.newSession('/work', {
      hidden: 'titles',
      providerLaunch: launch,
    })
    expect(spawned).toHaveLength(3)
    expect(await readdir(root)).toHaveLength(1)

    spawned[2]!.end()
    await until(async () => (await readdir(root)).length === 0)
    expect(connection.isClosed).toBe(false)
    await connection.removeHidden(doomed.sessionId, () => {})
    expect(connection.isClosed).toBe(false)

    // The active shared session remains open and functional.
    await expect(connection.setConfigOption(active.sessionId, 'model', 'next')).resolves.toEqual([
      expect.objectContaining({ id: 'model', value: 'next' }),
    ])
  })

  it('keeps what the process of a provider says of an account out of the account of the agent', async () => {
    const { connection, accounts } = setup(GOOSE)
    await connection.initialize('1.0.0')
    await until(() => accounts.length > 0)
    const launch = buildAcpProviderLaunch({
      harnessId: 'goose',
      protocol: 'chat',
      baseUrl: 'https://api.example.com/v1',
      token: 'sk-provider-secret',
      model: 'example-model',
      headers: {},
      modelIds: [],
      maxOutputTokens: null,
      contextWindow: null,
    })!

    await connection.newSession('/work', { providerLaunch: launch })
    await settle()

    expect(accounts).toEqual(['official'])
  })

  it('refuses to write the files of a provider session where it has no folder for them', async () => {
    const { connection, spawned } = setup(CODEWHALE)
    await connection.initialize('1.0.0')
    const launch = buildAcpProviderLaunch({
      harnessId: 'codewhale',
      protocol: 'chat',
      baseUrl: 'https://api.example.com/v1',
      token: 'sk-provider-secret',
      model: 'example-model',
      headers: {},
      modelIds: [],
      maxOutputTokens: null,
      contextWindow: null,
    })!

    await expect(connection.newSession('/work', { providerLaunch: launch })).rejects.toThrow(
      'no folder',
    )
    expect(spawned).toHaveLength(1)
  })
})

/** The files under a folder, links left alone, that hold the text. */
async function filesHolding(dir: string, text: string): Promise<string[]> {
  const found: string[] = []
  for (const name of await readdir(dir)) {
    const entry = path.join(dir, name)
    const info = await lstat(entry)
    if (info.isDirectory()) found.push(...(await filesHolding(entry, text)))
    else if (info.isFile() && (await readFile(entry, 'utf8')).includes(text)) found.push(entry)
  }
  return found
}

describe('a session on a model provider and one off it, per harness', () => {
  /** The harnesses that read their key from a file of the run: they have no variable to name. */
  const keyInFile: readonly HarnessId[] = ['dimcode']

  const harnesses: [HarnessId, AgentDefinition, ProviderProtocol, HostedDriver?][] = [
    ['goose', GOOSE, 'chat'],
    ['fast-agent', FAST_AGENT, 'chat'],
    ['codewhale', CODEWHALE, 'chat'],
    ['poolside', POOLSIDE, 'chat'],
    ['junie', JUNIE, 'chat'],
    ['mistral-vibe', MISTRAL_VIBE, 'chat'],
    ['codebuddy', CODEBUDDY, 'chat'],
    ['minion', MINION, 'chat'],
    ['vtcode', VTCODE, 'chat'],
    ['qoder', QODER, 'chat'],
    ['qoder-cn', QODER_CN, 'chat'],
    ['crow-cli', CROW_CLI, 'chat'],
    ['dimcode', DIMCODE, 'chat'],
    ['kimchi', KIMCHI, 'chat'],
    ['muse', MUSE, 'responses'],
    ['trae', TRAE, 'chat'],
    ['copilot', COPILOT, 'chat'],
    ['qwen', QWEN, 'chat', ACP_FOLDERS_DRIVER],
    ['stakpak', STAKPAK, 'chat'],
    ['grok', GROK, 'chat'],
    ['minimax', MINIMAX, 'chat'],
    ['kimi', KIMI, 'chat'],
    ['droid', DROID, 'chat'],
    ['hermes', HERMES, 'chat'],
  ]

  it.each(harnesses)(
    '%s never lets the settings of a provider reach a session off it',
    async (harnessId, def, protocol, driver) => {
      const root = path.join(await tempDir(), 'runs')
      const { connection, spawned } = setup(def, {
        providerRuns: root,
        ...(driver ? { driver } : {}),
      })
      await connection.initialize('1.0.0')
      const launch = buildAcpProviderLaunch({
        harnessId,
        protocol,
        baseUrl: 'https://api.example.com/v1',
        token: 'sk-provider-secret',
        model: harnessId === 'stakpak' ? 'gpt-example-model' : 'example-model',
        headers: {},
        modelIds: [],
        maxOutputTokens: null,
        contextWindow: null,
        user: { home: path.join(root, 'no-home'), env: {}, platform: 'linux', configDir: null },
      })!

      await connection.newSession('/work', { providerLaunch: launch })
      await connection.newSession('/work')

      // Two sessions off the provider and one on it: the shared process and one of its own.
      expect(spawned).toHaveLength(2)
      expect(JSON.stringify(spawned[0]!.options.env)).not.toContain('sk-provider-secret')
      expect(JSON.stringify(spawned[0]!.options.args)).not.toContain('example-model')
      if (keyInFile.includes(harnessId)) {
        expect(JSON.stringify(spawned[1]!.options.env)).not.toContain('sk-provider-secret')
        expect(await filesHolding(root, 'sk-provider-secret')).toHaveLength(1)
      } else {
        expect(Object.values(spawned[1]!.options.env)).toContain('sk-provider-secret')
      }
      expect(JSON.stringify(spawned[1]!.options.args)).not.toContain('sk-provider-secret')
    },
  )
  it('omp never lets its provider extension reach a session off the provider', async () => {
    const root = path.join(await tempDir(), 'runs')
    const { connection, spawned } = setup(OMP, { providerRuns: root })
    await connection.initialize('1.0.0')
    const provider: ModelProvider = {
      id: 'relay',
      name: 'Relay',
      icon: 'x',
      kind: 'custom',
      presetId: null,
      followPresetUpdates: false,
      endpoints: { chat: 'https://api.example.com/v1' },
      authKind: 'bearer',
      headers: {},
      isLocal: false,
      key: { set: true, last4: '1234' },
      currency: null,
      balanceSpec: null,
      balance: null,
      budget: null,
      models: [
        {
          id: 'example-model',
          name: 'example-model',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
      status: { state: 'connected', checkedAt: 1, latencyMs: 1, error: null },
      createdAt: 1,
      updatedAt: 1,
    }
    const launch = buildSessionProviderLaunch({
      harnessId: 'omp',
      provider,
      binding: { providerId: 'relay', mainModel: 'example-model' },
      protocol: 'chat',
      model: 'example-model',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-provider-secret',
    })

    await connection.newSession('/work', { providerLaunch: launch })
    await connection.newSession('/work')

    expect(spawned).toHaveLength(2)
    expect(JSON.stringify(spawned[0]!.options.env)).not.toContain('sk-provider-secret')
    expect(JSON.stringify(spawned[0]!.options.env)).not.toContain('KETTU_MODEL_PROVIDERS')
    expect(JSON.stringify(spawned[0]!.options.args)).not.toContain('kettu-provider')
    expect(Object.values(spawned[1]!.options.env)).toContain('sk-provider-secret')
    expect(JSON.stringify(spawned[1]!.options.args)).not.toContain('sk-provider-secret')
  })
})
