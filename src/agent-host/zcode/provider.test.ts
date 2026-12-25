// A ZCode session on a model API: where its key may go, which file every turn's process reads,
// and that a session on the user's own account runs exactly as before.

import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ZCODE } from '../agents/zcode'
import { AgentRequestError, type ConnectionHooks, type SessionOptions } from '../connection'
import type { HostedSpawn, HostedSpawnOptions } from '../driver'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import { ZCodeConnection } from './connection'
import {
  ZCODE_BUILTIN_PROVIDER_CONFIG_VAR,
  ZCODE_PERSONAL_PROVIDER_CONFIG_VAR,
} from './credentials'
import {
  renderZCodeProviderFile,
  zcodeApiType,
  ZCODE_PROVIDER_ID,
  type ZCodeProviderPayload,
} from './provider-file'

const KEY = 'sk-test-key-0123456789'
const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-zcode-provider-'))
  tempDirs.push(dir)
  return dir
}

const payload: ZCodeProviderPayload = {
  api: 'openai-chat-completions',
  providerName: 'Example',
  baseUrl: 'http://127.0.0.1:9/v1',
  apiKey: KEY,
  headers: { 'X-Team': 'blue' },
  model: 'model-a',
  models: [
    { id: 'model-a', name: 'Model A' },
    { id: 'model-b', name: 'Model B' },
  ],
}

function launch(overrides: Partial<ZCodeProviderPayload> = {}): SessionOptions {
  const spec: SessionProviderLaunchSpec = { env: {}, zcodeProvider: { ...payload, ...overrides } }
  return { providerLaunch: spec }
}

function child(
  io: (out: { stdout: PassThrough; stderr: PassThrough; close: (code: number) => void }) => void,
): ChildProcess {
  const proc = new EventEmitter() as ChildProcess
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  Object.assign(proc, { stdin: new PassThrough(), stdout, stderr })
  const close = (code: number): void => {
    stdout.end()
    stderr.end()
    proc.emit('close', code, null)
  }
  queueMicrotask(() => io({ stdout, stderr, close }))
  return proc
}

const BUILTIN = '/opt/ZCode/resources/config/provider/zcode-builtin.json'

interface Rig {
  connection: ZCodeConnection
  reconnect: () => Promise<ZCodeConnection>
  calls: HostedSpawnOptions[]
  runs: string
  authStates: string[]
  /** What each turn's process saw in the provider file when it started. */
  files: string[]
}

async function rig(
  options: {
    failWith?: string
    builtin?: boolean
    providerRuns?: boolean
    waitForProviderRunsReady?: () => Promise<void>
  } = {},
): Promise<Rig> {
  const root = await tempDir()
  const home = path.join(root, 'home')
  const kettuDir = path.join(root, 'kettu-ext')
  await mkdir(home, { recursive: true })
  const runs = path.join(root, 'provider-runs')
  const calls: HostedSpawnOptions[] = []
  const files: string[] = []
  const authStates: string[] = []
  const personal = path.join(home, '.zcode', 'v2', 'provider_config.json')
  const hooks: ConnectionHooks = {
    traffic: () => {},
    account: () => {},
    authState: (state) => authStates.push(state),
    ignored: () => {},
    log: () => {},
  }
  const spawn: HostedSpawn = (opts) => {
    calls.push(opts)
    const file = opts.env?.[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]
    return child(({ stdout, stderr, close }) => {
      void (async () => {
        files.push(file ? await readFile(file, 'utf8').catch(() => '') : '')
        if (options.failWith) {
          stderr.write(options.failWith)
          close(1)
          return
        }
        stdout.write(`${JSON.stringify({ type: 'result', sessionId: 'sess_1', response: 'ok' })}\n`)
        close(0)
      })()
    })
  }
  const spec = {
    command: '/opt/ZCode/zcode',
    args: ['/opt/ZCode/resources/glm/zcode.cjs'],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      ...(options.builtin === false ? {} : { [ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]: BUILTIN }),
      [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: personal,
    },
    shell: false,
    display: { command: '/opt/ZCode/zcode', args: [], env: {} },
  }
  const makeConnection = async (): Promise<ZCodeConnection> => {
    const conn = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec,
      env: { HOME: home },
      home,
      platform: 'linux',
      kettuDir,
      spawn,
      ...(options.providerRuns === false ? {} : { providerRuns: runs }),
      ...(options.waitForProviderRunsReady
        ? { waitForProviderRunsReady: options.waitForProviderRunsReady }
        : {}),
    })
    await conn.initialize()
    return conn
  }
  const connection = await makeConnection()
  return { connection, reconnect: makeConnection, calls, runs, authStates, files }
}

const turn = [{ type: 'text', text: 'hi' }] as const

describe('the provider file', () => {
  it('names one provider with the key, headers and models, and the model to start on', () => {
    const file = JSON.parse(renderZCodeProviderFile(payload, 'model-b')) as {
      config: {
        providerConfigRules: {
          providerRules: {
            providerId: string
            config: {
              access: { type: string; apiKey: string }
              api: { type: string; baseUrl: string; headers: Record<string, string> }
              personalModelIds: string[]
            }
          }[]
        }
        defaultModelSelection: { providerId: string; modelId: string }
      }
    }
    const [rule] = file.config.providerConfigRules.providerRules
    expect(rule?.providerId).toBe(ZCODE_PROVIDER_ID)
    expect(rule?.config.access).toEqual({ type: 'api-key', apiKey: KEY })
    expect(rule?.config.api).toEqual({
      type: 'openai-chat-completions',
      baseUrl: 'http://127.0.0.1:9/v1',
      headers: { 'X-Team': 'blue' },
    })
    expect(rule?.config.personalModelIds).toEqual(['model-b', 'model-a'])
    expect(file.config.defaultModelSelection).toEqual({
      providerId: ZCODE_PROVIDER_ID,
      modelId: 'model-b',
    })
  })

  it('has no wire protocol for Gemini, which reaches ZCode through the bridge', () => {
    expect(zcodeApiType('chat')).toBe('openai-chat-completions')
    expect(zcodeApiType('responses')).toBe('openai-responses')
    expect(zcodeApiType('anthropic')).toBe('anthropic-messages')
    expect(zcodeApiType('gemini')).toBeNull()
  })
})

describe('a ZCode session on a model API', () => {
  it('reads its key only from a private file that every turn of the session starts on', async () => {
    const { connection, calls, runs, files } = await rig()
    const { sessionId, config } = await connection.newSession('/repo', launch())
    await connection.prompt(sessionId, turn)
    await connection.prompt(sessionId, turn)

    const [run] = await readdir(runs)
    const folder = path.join(runs, run!)
    expect((await stat(folder)).mode & 0o777).toBe(0o700)
    const file = path.join(folder, 'provider.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)

    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.env?.[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]).toBe(file)
      expect(call.env?.[ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]).toBe(BUILTIN)
      // The key is in no argument and in no variable of the process.
      expect(JSON.stringify(call.args)).not.toContain(KEY)
      expect(Object.values(call.env ?? {}).join('\n')).not.toContain(KEY)
    }
    expect(files.every((text) => text.includes(KEY))).toBe(true)
    // What the menu offers is the API's models, with the one it started on selected.
    const model = config.find((option) => option.id === 'model')
    expect(model?.value).toBe('model-a')
    expect(model?.choices?.map((choice) => choice.value)).toEqual(['model-a', 'model-b'])
  })

  it('moves to another model by rewriting the file before the conversation has begun', async () => {
    const { connection, reconnect, files } = await rig()
    const { sessionId } = await connection.newSession('/repo', launch())
    await connection.closeSession(sessionId)
    connection.close()
    const restarted = await reconnect()
    const resumed = await restarted.resumeSession(sessionId, '/repo', launch())
    expect(resumed.config.find((option) => option.id === 'model')?.choices).toHaveLength(2)
    const options = await restarted.setConfigOption(sessionId, 'model', 'model-b')
    await restarted.prompt(sessionId, turn)

    expect(options.find((option) => option.id === 'model')?.value).toBe('model-b')
    expect(JSON.parse(files[0]!).config.defaultModelSelection.modelId).toBe('model-b')
    restarted.close()
  })

  it('keeps the model of a conversation that has begun, which ZCode would not change on resume', async () => {
    const { connection, reconnect, calls, files } = await rig()
    const { sessionId } = await connection.newSession('/repo', launch())
    await connection.prompt(sessionId, turn)

    await expect(connection.setConfigOption(sessionId, 'model', 'model-b')).rejects.toMatchObject({
      kind: 'agent_error',
    })
    const options = await connection.setConfigOption(sessionId, 'model', 'model-a')
    expect(options.find((option) => option.id === 'model')?.choices).toHaveLength(1)
    await connection.prompt(sessionId, turn)
    expect(JSON.parse(files[1]!).config.defaultModelSelection.modelId).toBe('model-a')

    // After closeSession reconnect, providerConfigOptions still marks the session as begun and resumes it.
    await connection.closeSession(sessionId)
    const afterClose = await connection.resumeSession(sessionId, '/repo', launch())
    expect(afterClose.config.find((option) => option.id === 'model')?.choices).toHaveLength(1)
    await expect(connection.setConfigOption(sessionId, 'model', 'model-b')).rejects.toMatchObject({
      kind: 'agent_error',
    })
    await connection.prompt(sessionId, turn)
    expect(calls[2]?.args.slice(-2)).toEqual(['--resume', 'sess_1'])

    // After full connection close + restart, the persisted remoteSessionId keeps model locked and resumes.
    connection.close()
    const restarted = await reconnect()
    const afterRestart = await restarted.resumeSession(sessionId, '/repo', launch())
    expect(afterRestart.config.find((option) => option.id === 'model')?.choices).toHaveLength(1)
    await expect(restarted.setConfigOption(sessionId, 'model', 'model-b')).rejects.toMatchObject({
      kind: 'agent_error',
    })
    await restarted.prompt(sessionId, turn)
    expect(calls[3]?.args.slice(-2)).toEqual(['--resume', 'sess_1'])
    restarted.close()
  })

  it('takes its folder away when the session ends or the connection closes', async () => {
    const { connection, runs } = await rig()
    const first = await connection.newSession('/repo', launch())
    await connection.newSession('/repo', launch())
    expect(await readdir(runs)).toHaveLength(2)

    await connection.closeSession(first.sessionId)
    expect(await readdir(runs)).toHaveLength(1)
    connection.close()
    await vi.waitFor(
      async () => {
        expect(await readdir(runs)).toHaveLength(0)
      },
      { timeout: 10_000, interval: 20 },
    )
  })

  it('fails as a refusal of the API, never as the user being signed out, and never names the key', async () => {
    const failure = `APICallError: Provider authentication failed. Authorization: Bearer ${KEY}`
    const { connection, authStates } = await rig({ failWith: failure })
    const { sessionId } = await connection.newSession('/repo', launch())
    authStates.length = 0

    const error = await connection.prompt(sessionId, turn).catch((reason: unknown) => reason)

    expect(error).toBeInstanceOf(AgentRequestError)
    expect((error as AgentRequestError).kind).toBe('agent_error')
    expect((error as Error).message).toContain('Provider authentication failed')
    expect((error as Error).message).not.toContain(KEY)
    expect(authStates).not.toContain('unauthenticated')
  })

  it('does not start without the built-in provider file ZCode wants beside it', async () => {
    const { connection, runs } = await rig({ builtin: false })

    await expect(connection.newSession('/repo', launch())).rejects.toBeInstanceOf(AgentRequestError)
    expect(await readdir(runs).catch(() => [])).toHaveLength(0)
  })

  it('does not start on a host with no folder for its files', async () => {
    const { connection } = await rig({ providerRuns: false })

    await expect(connection.newSession('/repo', launch())).rejects.toBeInstanceOf(AgentRequestError)
  })

  it('waits for leftover provider-run recovery before creating a private run', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let waitCalled = false
    const { connection, runs } = await rig({
      waitForProviderRunsReady: () => {
        waitCalled = true
        return gate
      },
    })

    const starting = connection.newSession('/repo', launch())
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(waitCalled).toBe(true)
    expect(await readdir(runs).catch(() => [])).toHaveLength(0)

    release()
    await starting
    expect(await readdir(runs)).toHaveLength(1)
  })
})

describe('a ZCode session on the user’s own account', () => {
  it('runs on the user’s own provider file and writes nothing', async () => {
    const { connection, calls, runs } = await rig()
    const { sessionId } = await connection.newSession('/repo')
    await connection.prompt(sessionId, turn)

    expect(calls[0]?.env?.[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]).toMatch(
      /\.zcode\/v2\/provider_config\.json$/,
    )
    expect(await readdir(runs).catch(() => [])).toHaveLength(0)
  })

  it('goes back to it when a session is attached again without a model API', async () => {
    const { connection, calls, runs } = await rig()
    const { sessionId } = await connection.newSession('/repo', launch())
    await connection.resumeSession(sessionId, '/repo', { providerLaunch: { env: {} } })
    await connection.prompt(sessionId, turn)

    expect(calls[0]?.env?.[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]).toMatch(/provider_config\.json$/)
    expect(await readdir(runs)).toHaveLength(0)
  })
})
