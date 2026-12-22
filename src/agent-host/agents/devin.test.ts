// What Devin's stored sign-in and model names tell: a computer without the sign-in is signed out,
// with nothing left of an earlier account, and a model is not named after an effort it has as an
// option. The other agents whose usage is read with a stored sign-in follow the first rule too.

import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption } from '@shared/thread'
import { hostSettings } from '../../main/settings-schema'
import { nameDevinModels } from '../acp/devin-models'
import { AgentOptionsStore, type AgentOptionsFile } from '../agent-options'
import { AgentManager } from '../agents'
import type { AgentDefinition } from '../catalog'
import { Diagnostics } from '../diagnostics'
import type { Env } from '../find-command'
import { EnvironmentService } from '../shell-env'
import type { AgentsFile, JsonFile } from '../storage'
import { tempFolder } from '../testing/temp'
import { CLINE } from './cline'
import { CODEBUDDY } from './codebuddy'
import { DEVIN } from './devin'
import { KIMI } from './kimi'
import { MINIMAX } from './minimax'

const settings = (def: AgentDefinition): HostSettings => ({
  ...hostSettings(DEFAULT_SETTINGS, 'en'),
  agents: { [def.id]: { enabled: true } },
})

/** An agent an earlier run left signed in with a plan, on a computer whose home is `home`. */
async function signedInBefore(def: AgentDefinition, home: string, env: Env = {}) {
  const agents = new AgentManager({
    catalog: [def],
    platform: 'linux',
    nodeRuntime: { command: process.execPath, env: {} },
    appVersion: '0.1.0',
    homeDir: home,
    env: new EnvironmentService({
      platform: 'linux',
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: { HOME: home, PATH: home, ...env },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    }),
    diagnostics: new Diagnostics(),
    detect: async () => ({
      state: 'available',
      spec: {
        command: def.id,
        args: [],
        env: {},
        shell: false,
        display: { command: def.id, args: [], env: {} },
      },
      adapter: null,
      cli: { path: path.join(home, def.id), version: '9999.0.0', variable: null, problem: null },
    }),
    launcher: {
      launch: () => {
        throw new Error('No agent runs in this test')
      },
    },
    settings: () => settings(def),
    reportsDir: path.join(home, 'reports'),
    adaptersDir: path.join(home, 'adapters'),
    probeCli: async () => ({ version: '9999.0.0' }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  agents.hooks = {
    liveSessions: () => 0,
    activeSessions: () => 0,
    busySessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: () => {},
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }
  const earlier: AgentsFile = { version: 1, agents: {} }
  earlier.agents[def.id] = {
    account: { kind: 'account', label: 'Old Plan', email: null },
    limits: [
      {
        window: 'seven_day',
        label: 'Weekly',
        usedPercent: 76,
        resetsAt: null,
        state: 'ok',
        observedAt: 1,
      },
    ],
  }
  agents.restore(earlier)
  await agents.detectAll()
  return agents
}

async function write(home: string, file: string, text: string): Promise<void> {
  const target = path.join(home, file)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, text, 'utf8')
}

const DEVIN_FILE = '.local/share/devin/credentials.toml'

function expectSignedOut(agents: AgentManager, id: AgentId): void {
  expect(agents.status(id)).toMatchObject({ signIn: 'required', account: null, limits: [] })
}

function expectKept(agents: AgentManager, id: AgentId): void {
  const status = agents.status(id)
  expect(status.signIn).not.toBe('required')
  expect(status.account?.label).toBe('Old Plan')
  expect(status.limits).toHaveLength(1)
}

describe('a stored sign-in that is missing (#8881)', () => {
  it('signs Devin out and drops the old plan and usage', async () => {
    const home = await tempFolder('kettu-devin-signed-out-')
    const agents = await signedInBefore(DEVIN, home)
    try {
      await agents.refreshLimits('devin', { force: true })
      expectSignedOut(agents, 'devin')
      expect(agents.status('devin').limitsError ?? null).toBeNull()
      expect(agents.status('devin').authMethods).toMatchObject([
        { id: 'devin-login', type: 'terminal', command: 'devin auth login' },
      ])
    } finally {
      await agents.stopAll()
    }
  })

  it('keeps the plan when Devin has a sign-in that could not be used', async () => {
    const home = await tempFolder('kettu-devin-kept-')
    // Nothing listens on the discard port, so the vendor cannot be reached.
    const agents = await signedInBefore(DEVIN, home, { HTTPS_PROXY: 'http://127.0.0.1:9' })
    try {
      await write(home, DEVIN_FILE, 'windsurf_api_key = "fake-key"\n')
      await expect(agents.refreshLimits('devin', { force: true })).rejects.toThrow()
      expectKept(agents, 'devin')

      await write(
        home,
        DEVIN_FILE,
        'windsurf_api_key = "fake-key"\napi_server_url = "https://devin.example"\n',
      )
      await expect(agents.refreshLimits('devin', { force: true })).rejects.toThrow()
      expectKept(agents, 'devin')

      // A folder in its place cannot be read, which is no proof that there is no sign-in.
      await rm(path.join(home, DEVIN_FILE))
      await mkdir(path.join(home, DEVIN_FILE))
      await expect(agents.refreshLimits('devin', { force: true })).rejects.toThrow()
      expectKept(agents, 'devin')
    } finally {
      await agents.stopAll()
    }
  })

  it('does not take Devin with a key of its environment for signed out', async () => {
    const home = await tempFolder('kettu-devin-key-')
    const agents = await signedInBefore(DEVIN, home, { WINDSURF_API_KEY: 'fake-key' })
    try {
      await expect(agents.refreshLimits('devin', { force: true })).rejects.toThrow()
      expectKept(agents, 'devin')
    } finally {
      await agents.stopAll()
    }
  })

  it.each([KIMI, MINIMAX, CLINE, CODEBUDDY])('signs $name out the same way', async (def) => {
    const home = await tempFolder('kettu-stored-signed-out-')
    const agents = await signedInBefore(def, home)
    try {
      await agents.refreshLimits(def.id, { force: true })
      expectSignedOut(agents, def.id)
    } finally {
      await agents.stopAll()
    }
  })

  it.each([
    [KIMI, '.kimi-code/config.toml', '[providers.own]\ntype = "openai"\napi_key = "fake-key"\n'],
    [MINIMAX, '.minimax/config.yaml', 'custom_provider:\n  own:\n    enabled: true\n'],
    [
      CLINE,
      '.cline/data/settings/providers.json',
      '{"providers":{"openrouter":{"settings":{"apiKey":"fake-key"}}}}',
    ],
  ])('does not take $name with a provider of its own for signed out', async (def, file, text) => {
    const home = await tempFolder('kettu-stored-own-key-')
    await write(home, file, text)
    const agents = await signedInBefore(def, home)
    try {
      await expect(agents.refreshLimits(def.id, { force: true })).rejects.toThrow()
      expectKept(agents, def.id)
    } finally {
      await agents.stopAll()
    }
  })
})

describe('the names of Devin models (#8885)', () => {
  const effort: ConfigOption = {
    id: 'thought_level',
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    value: 'max',
    choices: [
      { value: 'medium', name: 'Medium' },
      { value: 'xhigh', name: 'XHigh' },
      { value: 'max', name: 'Max' },
    ],
  }
  const models = (value: string): ConfigOption => ({
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value,
    choices: [
      { value: 'swe-2-1-medium', name: 'SWE-2.1 Medium' },
      { value: 'swe-2-medium', name: 'SWE-2 Medium' },
      { value: 'gpt-codex-max-medium', name: 'GPT Codex Max' },
    ],
  })
  const names = (config: readonly ConfigOption[] | undefined) =>
    config?.find((option) => option.category === 'model')?.choices?.map((choice) => choice.name)

  it('leaves the effort out only for a model with an effort option, and keeps its id', () => {
    const named = nameDevinModels([models('swe-2-1-medium'), effort], new Map())
    expect(names(named)).toEqual(['SWE-2.1', 'SWE-2 Medium', 'GPT Codex Max'])
    expect(named[0]?.value).toBe('swe-2-1-medium')
    expect(named[0]?.choices?.[0]?.value).toBe('swe-2-1-medium')

    expect(names(nameDevinModels([models('swe-2-1-medium')], new Map()))).toEqual([
      'SWE-2.1 Medium',
      'SWE-2 Medium',
      'GPT Codex Max',
    ])
    // "Max" belongs to this model's name: its id ends in another effort.
    expect(names(nameDevinModels([models('gpt-codex-max-medium'), effort], new Map()))).toEqual([
      'SWE-2.1 Medium',
      'SWE-2 Medium',
      'GPT Codex Max',
    ])
  })

  it('never gives two models one name', () => {
    const model = models('swe-2-1-medium')
    model.choices!.push({ value: 'swe-2-1', name: 'SWE-2.1' })
    expect(names(nameDevinModels([model, effort], new Map()))?.[0]).toBe('SWE-2.1 Medium')
  })

  it('names the models New session lists by the efforts seen in earlier sessions', () => {
    const store = new AgentOptionsStore({
      file: { save: () => {} } as unknown as JsonFile<AgentOptionsFile>,
      changed: () => {},
    })
    store.started('devin', [models('swe-2-1-medium'), effort])
    store.started('devin', [models('swe-2-medium'), effort])
    expect(names(store.get('devin')?.config)).toEqual(['SWE-2.1', 'SWE-2', 'GPT Codex Max'])
  })
})
