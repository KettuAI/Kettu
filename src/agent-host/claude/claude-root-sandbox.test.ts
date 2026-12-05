// Root sandbox detection for Claude Code inside AgentManager: verifies that IS_SANDBOX=1
// coming from either the login shell environment or Kettu's per-agent launchEnv unlocks
// Full access and preserves bypassPermissions as the default mode.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from '../agents'
import { CLAUDE_CODE } from '../catalog'
import { Diagnostics } from '../diagnostics'
import { parseRegistry } from '../registry'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'

const originalGetuid = process.getuid
const originalSandbox = process.env.IS_SANDBOX

function setRootUid(): void {
  Object.defineProperty(process, 'getuid', {
    value: () => 0,
    configurable: true,
    writable: true,
  })
}

afterEach(() => {
  if (originalGetuid === undefined) {
    delete (process as { getuid?: () => number }).getuid
  } else {
    Object.defineProperty(process, 'getuid', {
      value: originalGetuid,
      configurable: true,
      writable: true,
    })
  }
  if (originalSandbox === undefined) delete process.env.IS_SANDBOX
  else process.env.IS_SANDBOX = originalSandbox
})

function makeSettings(): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: { 'claude-code': { enabled: true } },
    addedAgents: [],
    disabledAgents: [],
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

async function setupClaudeManager(options: {
  shellEnv?: Record<string, string>
  launchEnv?: Record<string, string>
}) {
  const root = await tempFolder('kettu-claude-root-sandbox-')
  const claudeDir = path.join(root, '.claude')
  await mkdir(claudeDir, { recursive: true })
  await writeFile(
    path.join(claudeDir, 'settings.json'),
    JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }),
    'utf8',
  )
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const baseEnv: Record<string, string> = {
    PATH: '',
    HOME: root,
    CLAUDE_CONFIG_DIR: claudeDir,
    ...(options.shellEnv ?? {}),
  }
  const nodeRuntime = { command: process.execPath, env: {} }
  const env = new EnvironmentService({
    platform,
    nodeRuntime,
    baseEnv,
    resolve: async ({ baseEnv: current }) => ({
      env: current,
      source: 'login-shell',
      shell: '/bin/bash',
      durationMs: 0,
      warning: null,
    }),
    probe: async () => ({
      nodeVersion: '22.14.0',
      npmPath: '/usr/bin/npm',
      nodePath: process.execPath,
    }),
  })
  await env.ready()
  const agents = new AgentManager({
    catalog: [CLAUDE_CODE],
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env,
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        throw new Error('launcher should not be called in this test')
      },
    },
    settings: () => makeSettings(),
    reportsDir: path.join(root, 'reports'),
    adaptersDir: path.join(root, 'adapters'),
    bundled: { registry: parseRegistry({ agents: [] })!, kettu: new Map(), manifest: null },
    ...(options.launchEnv
      ? { launchEnv: (_agentId, current) => ({ ...current, ...options.launchEnv }) }
      : {}),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  return { agents, root }
}

describe('Claude Code Full access under root with IS_SANDBOX=1', () => {
  it('blocks Full access and falls back to default mode when root lacks IS_SANDBOX=1', async () => {
    setRootUid()
    delete process.env.IS_SANDBOX
    const { agents, root } = await setupClaudeManager({})
    expect(agents.offersFullAccess('claude-code')).toBe(false)
    expect(await agents.defaultMode('claude-code', root)).toBe('default')
  })

  it('allows Full access when IS_SANDBOX=1 comes from the resolved shell environment', async () => {
    setRootUid()
    delete process.env.IS_SANDBOX
    const { agents, root } = await setupClaudeManager({ shellEnv: { IS_SANDBOX: '1' } })
    expect(agents.offersFullAccess('claude-code')).toBe(true)
    expect(await agents.defaultMode('claude-code', root)).toBe('bypassPermissions')
  })

  it('allows Full access when IS_SANDBOX=1 comes from per-agent launchEnv overrides', async () => {
    setRootUid()
    delete process.env.IS_SANDBOX
    const { agents, root } = await setupClaudeManager({ launchEnv: { IS_SANDBOX: '1' } })
    expect(agents.offersFullAccess('claude-code')).toBe(true)
    expect(await agents.defaultMode('claude-code', root)).toBe('bypassPermissions')
  })
})
