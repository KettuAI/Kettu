// A start of GLM Agent while its credentials file changes under it.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { hostSettings } from '../../main/settings-schema'
import type { ExitInfo, SpawnedAgent } from '../agent-process'
import { AgentManager } from '../agents'
import { GLM } from '../agents/glm'
import type { AgentConnection, AgentInit } from '../connection'
import { Diagnostics } from '../diagnostics'
import { EnvironmentService } from '../shell-env'
import { clearGlmKey, glmCredentialsFile, writeGlmKey } from './credentials'

const FAKE_KEY = 'fake-key-1'
const OTHER_FAKE_KEY = 'fake-key-2'

let root: string
let file: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-glm-start-'))
  file = glmCredentialsFile({ XDG_CONFIG_HOME: root }, root, process.platform)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** A manager of GLM Agent alone, whose processes answer `initialize` once `initializing` is done. */
async function harness(initializing: () => Promise<void> = async () => {}) {
  const program = path.join(root, 'glm-acp-agent')
  await writeFile(program, '')
  const { platform } = process
  const nodeRuntime = { command: process.execPath, env: {} }
  const env = new EnvironmentService({
    platform,
    nodeRuntime,
    baseEnv: { PATH: '', HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root },
    resolve: async ({ baseEnv }) => ({
      env: baseEnv,
      source: 'inherited',
      shell: null,
      durationMs: 0,
      warning: null,
    }),
    probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
  })
  const launches: { stopped: boolean }[] = []
  const agents = new AgentManager({
    catalog: [GLM],
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env,
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        const run = { stopped: false }
        launches.push(run)
        let exit!: (info: ExitInfo) => void
        const exited = new Promise<ExitInfo>((resolve) => (exit = resolve))
        const end = (): ExitInfo => {
          const info: ExitInfo = { code: 0, signal: null }
          run.stopped = true
          exit(info)
          return info
        }
        return {
          pid: 6000 + launches.length,
          startedAt: Date.now(),
          exited,
          get hasExited() {
            return run.stopped
          },
          stop: async () => end(),
          kill: async () => void end(),
          transport: { kind: 'stdio', stdin: new PassThrough(), stdout: new PassThrough() },
          child: {} as SpawnedAgent['child'],
        }
      },
    },
    drivers: {
      'acp-providers': {
        kind: 'process',
        connect: () => {
          let closed = false
          return {
            get isClosed() {
              return closed
            },
            closed: new Promise<void>(() => {}),
            initialize: async (): Promise<AgentInit> => {
              await initializing()
              return {
                name: 'GLM Agent',
                version: '1.0.0',
                authMethods: [],
                raw: {},
                capabilities: {},
              } as unknown as AgentInit
            },
            close: () => {
              closed = true
            },
          } as unknown as AgentConnection
        },
      },
    },
    settings: () => ({
      ...hostSettings(DEFAULT_SETTINGS, 'en'),
      agents: { glm: { enabled: true } },
    }),
    reportsDir: path.join(root, 'reports'),
    adaptersDir: path.join(root, 'adapters'),
    detect: async () => ({
      state: 'available',
      spec: {
        command: program,
        args: [],
        env: {},
        shell: false,
        display: { command: program, args: [], env: {} },
      },
      adapter: null,
    }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  agents.hooks = {
    liveSessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: () => {},
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }
  await agents.detectAll()
  const signIn = () => agents.statuses().find((status) => status.id === 'glm')?.signIn
  return { agents, launches, signIn }
}

/** Fails instead of hanging when the start waits for itself. */
async function settles(start: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The start did not settle')), 2_000)
  })
  await Promise.race([start, late]).finally(() => clearTimeout(timer))
}

describe('GLM Agent start', () => {
  it('starts once with a key added since the agent was detected', async () => {
    const { agents, launches, signIn } = await harness()
    expect(signIn()).toBe('required')
    await writeGlmKey(file, FAKE_KEY)

    await settles(agents.ensureReady('glm'))
    expect(launches).toEqual([{ stopped: false }])
    expect(signIn()).toBe('signed-in')
    await agents.stopAll()
  })

  it('starts once when the key file was deleted since the agent was detected', async () => {
    await writeGlmKey(file, FAKE_KEY)
    const { agents, launches, signIn } = await harness()
    expect(signIn()).toBe('signed-in')
    await rm(file)

    await settles(agents.ensureReady('glm'))
    expect(launches).toEqual([{ stopped: false }])
    expect(signIn()).toBe('required')
    await agents.stopAll()
  })

  it('settles when the key changes again during the start, and the next read applies it', async () => {
    const { agents, launches, signIn } = await harness(async () => {
      if (launches.length === 1) await clearGlmKey(file)
    })
    await writeGlmKey(file, FAKE_KEY)

    await settles(agents.ensureReady('glm'))
    expect(launches).toEqual([{ stopped: false }])

    await settles(agents.refreshAccount('glm'))
    expect(launches).toEqual([{ stopped: true }])
    expect(signIn()).toBe('required')

    await writeGlmKey(file, OTHER_FAKE_KEY)
    await settles(agents.ensureReady('glm'))
    expect(launches).toEqual([{ stopped: true }, { stopped: false }])
    expect(signIn()).toBe('signed-in')
    await agents.stopAll()
  })

  it('does not restart for a key that did not change', async () => {
    await writeGlmKey(file, FAKE_KEY)
    const { agents, launches, signIn } = await harness()

    await settles(agents.ensureReady('glm'))
    await settles(agents.refreshAccount('glm'))
    await settles(agents.ensureReady('glm'))
    expect(launches).toEqual([{ stopped: false }])
    expect(signIn()).toBe('signed-in')
    await agents.stopAll()
  })
})
