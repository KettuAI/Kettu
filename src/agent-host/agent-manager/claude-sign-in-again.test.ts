import { chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { PlanLimit } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { TextRing } from '../ring'
import { AgentManager } from '../agents'
import { CLAUDE_CODE } from '../agents/claude-code'
import { AgentRequestError, type AgentConnection, type AgentInit } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { AgentDriver } from '../driver'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'

const INIT: AgentInit = {
  name: 'Claude Code',
  version: '2.1.356',
  capabilities: {
    loadSession: false,
    listSessions: false,
    resumeSession: false,
    closeSession: false,
    deleteSession: false,
    forkSession: false,
    forkAtMessage: false,
    ownTitles: null,
    logout: false,
    steering: false,
    mcpHttp: false,
    mcpSse: false,
    mcpStdio: false,
    prompt: { image: false, audio: false, embeddedContext: false },
  },
  authMethods: [],
  raw: null,
}

/** A manager with a made-up Claude Code, whose `auth status` and usage the test decides. */
async function claude() {
  const root = await tempFolder('kettu-claude-sign-in-again-')
  const home = path.join(root, 'home')
  const cli = path.join(root, 'claude')
  const sdk = path.join(root, 'claude-sdk.mjs')
  const settingsFile = path.join(home, '.claude', 'settings.json')
  await mkdir(path.dirname(settingsFile), { recursive: true })
  await writeFile(cli, '#!/bin/sh\nexit 0\n')
  await chmod(cli, 0o755)
  await writeFile(sdk, 'export {}\n')
  const state = { loggedIn: true, usageRefused: false }
  const signedIn: string[] = []
  const nodeRuntime = { command: process.execPath, env: {} }
  const platform = process.platform
  const driver: AgentDriver = {
    kind: 'hosted',
    reads: { limits: true },
    connect: () =>
      ({
        closed: new Promise<void>(() => {}),
        isClosed: false,
        initialize: async () => INIT,
        readLimits: async (): Promise<PlanLimit[]> => {
          if (state.usageRefused) throw new AgentRequestError('auth_required', '401')
          return []
        },
        close: () => {},
      }) as unknown as AgentConnection,
  }
  const settings = {
    ...DEFAULT_SETTINGS,
    locale: 'en',
    initialSetupDone: true,
    agents: { 'claude-code': { enabled: true } },
    addedAgents: [],
    disabledAgents: [],
    usage: { fromComputer: false },
    sessionTitles: true,
    lightModel: { mode: 'small' },
    defaultAgent: null,
  } as unknown as HostSettings
  const agents = new AgentManager({
    catalog: [CLAUDE_CODE],
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '/usr/bin', HOME: home, USERPROFILE: home },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: process.version, npmPath: null, nodePath: null }),
    }),
    homeDir: home,
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        throw new Error('A hosted harness starts no process here')
      },
    },
    drivers: { 'claude-sdk': driver },
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    detect: async () => ({
      state: 'available',
      spec: {
        command: sdk,
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: cli },
        shell: false,
        display: { command: sdk, args: [], env: {} },
        cli,
      },
      adapter: null,
      cli: { path: cli, version: '2.1.356', variable: null, problem: null },
    }),
    runProgram: async () => ({
      code: state.loggedIn ? 0 : 1,
      signal: null,
      output: new TextRing(4096),
      stdout: JSON.stringify(
        state.loggedIn
          ? {
              loggedIn: true,
              authMethod: 'claude.ai',
              apiProvider: 'firstParty',
              email: 'ada@example.com',
              subscriptionType: 'pro',
            }
          : { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' },
      ),
      timedOut: false,
      aborted: false,
    }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  onTestFinished(() => agents.stopAll())
  agents.hooks = { ...agents.hooks, signedIn: (id) => signedIn.push(id) }
  await agents.list()
  await agents.refreshAccount('claude-code', { force: true })
  const status = () => {
    const { signIn, credentialExpired } = agents.status('claude-code')
    return { signIn, expired: credentialExpired === true }
  }
  return { agents, state, status, signedIn, settingsFile }
}

const SIGNED_IN = { signIn: 'signed-in', expired: false }
const REFUSED = { signIn: 'required', expired: true }

it('goes on after a new sign-in, and asks again when a request is refused again (#9803)', async () => {
  // In the terminal Kettu opened, or outside it, where only the next read of the account tells.
  for (const options of [{ force: true, afterSignIn: true }, { force: true }, {}]) {
    const c = await claude()
    expect(c.status()).toEqual(SIGNED_IN)
    c.agents.authRequired('claude-code', { credentialExpired: true })
    expect(c.status()).toEqual(REFUSED)
    // A session that only starts proves nothing.
    c.agents.signedIn('claude-code')
    expect(c.status()).toEqual(REFUSED)

    await c.agents.refreshAccount('claude-code', options)
    expect(c.status()).toEqual(SIGNED_IN)
    expect(c.signedIn).toEqual(['claude-code'])
    c.agents.signedIn('claude-code', { verified: true })
    expect(c.status()).toEqual(SIGNED_IN)

    c.agents.authRequired('claude-code', { credentialExpired: true })
    expect(c.status()).toEqual(REFUSED)
  }
})

it('keeps asking while Claude Code is signed out or its usage is refused (#9803)', async () => {
  const c = await claude()
  c.agents.authRequired('claude-code', { credentialExpired: true })
  c.state.loggedIn = false
  await c.agents.refreshAccount('claude-code', { force: true, afterSignIn: true })
  expect(c.status()).toEqual(REFUSED)

  c.state.loggedIn = true
  c.state.usageRefused = true
  await c.agents.refreshAccount('claude-code', { force: true, afterSignIn: true }).catch(() => {})
  expect(c.status()).toEqual(REFUSED)
})

it('goes on with a key set in the settings file after a refused sign-in (#9803)', async () => {
  const c = await claude()
  c.agents.authRequired('claude-code', { credentialExpired: true })
  await writeFile(c.settingsFile, JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-made-up' } }))
  await c.agents.refreshAccount('claude-code', { force: true })
  expect(c.status()).toEqual(SIGNED_IN)
})
