import { chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from './agents'
import { FAST_AGENT } from './agents/fast-agent'
import { MINION } from './agents/minion'
import { detectAgent, displayCommand, type DetectContext } from './catalog'
import { Diagnostics } from './diagnostics'
import { parseBundled } from './harness-versions'
import { TextRing } from './ring'
import { EnvironmentService } from './shell-env'
import { tempFolder } from './testing/temp'
import { readUvxVersion, uvxFetchArgs, uvxLaunchArgs, writeUvxVersion } from './uvx-install'

const NODE_RUNTIME = { command: '/usr/bin/node', env: {} }

function makeSettings(overrides: Partial<HostSettings> = {}): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: {},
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
    ...overrides,
  }
}

function makeUvxDetectContext(
  uvxPath: string,
  adaptersDir: string,
  version: string,
  overrides: Partial<DetectContext> = {},
): DetectContext {
  return {
    platform: 'darwin',
    env: { PATH: path.dirname(uvxPath) },
    nodeRuntime: NODE_RUNTIME,
    binaryOverride: null,
    node: { nodePath: null, nodeVersion: null, npmPath: null },
    adaptersDir,
    versions: { wanted: version },
    uvxVersion: async () => version,
    isExecutable: async (file) => file === uvxPath,
    isDesktopApp: async () => false,
    probeCli: async () => ({ version: '0.13.0' }),
    ...overrides,
  }
}

describe('uvxLaunchArgs and uvxFetchArgs', () => {
  it('keeps standard positional argv when no extra dependency requirements are given', () => {
    expect(uvxLaunchArgs('fast-agent-acp', ['-x'], '0.10.1')).toEqual([
      'fast-agent-acp==0.10.1',
      '-x',
    ])
    expect(uvxLaunchArgs('fast-agent-acp', ['-x'], null)).toEqual(['fast-agent-acp', '-x'])
    expect(uvxLaunchArgs('fast-agent-acp', ['-x'], '0.10.1', [])).toEqual([
      'fast-agent-acp==0.10.1',
      '-x',
    ])
    expect(uvxLaunchArgs('fast-agent-acp', ['-x'], '0.10.1', ['  ', ''])).toEqual([
      'fast-agent-acp==0.10.1',
      '-x',
    ])
    expect(uvxFetchArgs('fast-agent-acp', '0.10.1')).toEqual([
      '--from',
      'fast-agent-acp==0.10.1',
      'python',
      '--version',
    ])
  })

  it('uses --from and --with when extra dependency constraints are specified', () => {
    expect(uvxLaunchArgs('minion-code', ['acp'], '0.1.45', ['agent-client-protocol<1'])).toEqual([
      '--from',
      'minion-code==0.1.45',
      '--with',
      'agent-client-protocol<1',
      'minion-code',
      'acp',
    ])
    expect(uvxLaunchArgs('minion-code', ['acp'], null, ['agent-client-protocol<1'])).toEqual([
      '--from',
      'minion-code',
      '--with',
      'agent-client-protocol<1',
      'minion-code',
      'acp',
    ])
    expect(uvxLaunchArgs('example-pkg', ['serve'], '1.2.3', ['dep-a<2', 'dep-b>=0.5'])).toEqual([
      '--from',
      'example-pkg==1.2.3',
      '--with',
      'dep-a<2',
      '--with',
      'dep-b>=0.5',
      'example-pkg',
      'serve',
    ])
    expect(uvxFetchArgs('minion-code', '0.1.45', ['agent-client-protocol<1'])).toEqual([
      '--from',
      'minion-code==0.1.45',
      '--with',
      'agent-client-protocol<1',
      'python',
      '--version',
    ])
  })
})

describe('Minion Code and uvx harness launch detection', () => {
  it('constrains agent-client-protocol<1 for Minion Code in displayCommand and detectAgent', async () => {
    const dir = await tempFolder('kettu-uvx-minion-')
    const uvxPath = path.join(dir, 'bin', 'uvx')
    const adaptersDir = path.join(dir, 'harnesses')

    expect(displayCommand(MINION, NODE_RUNTIME, null, adaptersDir, null, '0.1.45')).toEqual({
      command: 'uvx',
      args: [
        '--from',
        'minion-code==0.1.45',
        '--with',
        'agent-client-protocol<1',
        'minion-code',
        'acp',
      ],
      env: {},
    })
    expect(displayCommand(MINION, NODE_RUNTIME, null, adaptersDir, null, null)).toEqual({
      command: 'uvx',
      args: ['--from', 'minion-code', '--with', 'agent-client-protocol<1', 'minion-code', 'acp'],
      env: {},
    })

    const detected = await detectAgent(MINION, makeUvxDetectContext(uvxPath, adaptersDir, '0.1.45'))
    expect(detected.state).toBe('available')
    if (detected.state === 'available') {
      expect(detected.spec?.command).toBe(uvxPath)
      expect(detected.spec?.args).toEqual([
        '--from',
        'minion-code==0.1.45',
        '--with',
        'agent-client-protocol<1',
        'minion-code',
        'acp',
      ])
      expect(detected.spec?.display).toEqual({
        command: 'uvx',
        args: [
          '--from',
          'minion-code==0.1.45',
          '--with',
          'agent-client-protocol<1',
          'minion-code',
          'acp',
        ],
        env: {},
      })
    }
  })

  it('does not pass uvx flags when a user overrides Minion Code with a direct binary', async () => {
    const dir = await tempFolder('kettu-uvx-minion-override-')
    const customBinary = path.join(dir, 'minion-code')
    const adaptersDir = path.join(dir, 'harnesses')

    expect(displayCommand(MINION, NODE_RUNTIME, customBinary, adaptersDir, null, '0.1.45')).toEqual(
      {
        command: customBinary,
        args: ['acp'],
        env: {},
      },
    )

    const detected = await detectAgent(
      MINION,
      makeUvxDetectContext(path.join(dir, 'uvx'), adaptersDir, '0.1.45', {
        binaryOverride: customBinary,
        isExecutable: async (file) => file === customBinary,
        probeCli: async () => ({ version: '0.1.45' }),
      }),
    )
    expect(detected.state).toBe('available')
    if (detected.state === 'available') {
      expect(detected.spec?.command).toBe(customBinary)
      expect(detected.spec?.args).toEqual(['acp'])
      expect(detected.spec?.display.args).toEqual(['acp'])
    }
  })

  it('leaves other uvx harnesses such as fast-agent unchanged', async () => {
    const dir = await tempFolder('kettu-uvx-fast-agent-')
    const uvxPath = path.join(dir, 'bin', 'uvx')
    const adaptersDir = path.join(dir, 'harnesses')

    expect(displayCommand(FAST_AGENT, NODE_RUNTIME, null, adaptersDir, null, '0.10.1')).toEqual({
      command: 'uvx',
      args: ['fast-agent-acp==0.10.1', '-x'],
      env: { FAST_AGENT_MODEL: 'codexplan' },
    })

    const detected = await detectAgent(
      FAST_AGENT,
      makeUvxDetectContext(uvxPath, adaptersDir, '0.10.1'),
    )
    expect(detected.state).toBe('available')
    if (detected.state === 'available') {
      expect(detected.spec?.command).toBe(uvxPath)
      expect(detected.spec?.args).toEqual(['fast-agent-acp==0.10.1', '-x'])
      expect(detected.spec?.display.args).toEqual(['fast-agent-acp==0.10.1', '-x'])
    }
  })
})

describe('AgentManager uvx install and update argv', () => {
  async function createUvxManager(
    options: {
      settings?: HostSettings
      registryVersion?: string
      onStatus?: (status: AgentStatus) => void
    } = {},
  ) {
    const root = await tempFolder('kettu-uvx-manager-')
    const binDir = path.join(root, 'bin')
    const adaptersDir = path.join(root, 'harnesses')
    const uvxName = process.platform === 'win32' ? 'uvx.cmd' : 'uvx'
    const uvxPath = path.join(binDir, uvxName)
    await mkdir(binDir, { recursive: true })
    await writeFile(uvxPath, '#!/bin/sh\nexit 0\n', 'utf8')
    if (process.platform !== 'win32') await chmod(uvxPath, 0o755)

    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const env = new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: binDir, HOME: root },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })

    const runs: { program: string; args: string[] }[] = []
    const bundled = parseBundled({
      registry: {
        agents: [
          {
            id: 'fast-agent',
            version: '0.10.1',
            distribution: { uvx: { package: 'fast-agent-acp==0.10.1' } },
          },
          {
            id: 'minion-code',
            version: options.registryVersion ?? '0.1.44',
            distribution: {
              uvx: { package: `minion-code@${options.registryVersion ?? '0.1.44'}` },
            },
          },
        ],
      },
      kettu: {
        minion: { version: '0.1.45' },
      },
    })

    const agents = new AgentManager({
      catalog: [MINION, FAST_AGENT],
      platform,
      nodeRuntime,
      appVersion: '0.1.0',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('ACP launch should not run during uvx install/update tests')
        },
      },
      settings: () => options.settings ?? makeSettings(),
      reportsDir: path.join(root, 'reports'),
      adaptersDir,
      bundled,
      probeCli: async () => ({ version: '0.13.0' }),
      runProgram: async (run) => {
        runs.push({ program: run.program, args: [...run.args] })
        return {
          code: 0,
          signal: null,
          output: new TextRing(1024),
          stdout: 'Python 3.12.0\n',
          timedOut: false,
          aborted: false,
        }
      },
      status: (status) => {
        options.onStatus?.(status)
      },
      processes: () => {},
      authCommands: () => {},
    })

    return { agents, runs, uvxPath, adaptersDir }
  }

  it('passes --with agent-client-protocol<1 when installing Minion Code but not fast-agent', async () => {
    const { agents, runs, uvxPath, adaptersDir } = await createUvxManager()
    try {
      await agents.install('minion')
      expect(runs).toEqual([
        {
          program: uvxPath,
          args: [
            '--from',
            'minion-code==0.1.45',
            '--with',
            'agent-client-protocol<1',
            'python',
            '--version',
          ],
        },
      ])
      expect(await readUvxVersion(adaptersDir, 'minion')).toBe('0.1.45')
      expect(agents.status('minion').state).toBe('available')
      expect(agents.status('minion').launchCommand).toBe(
        "uvx --from minion-code==0.1.45 --with 'agent-client-protocol<1' minion-code acp",
      )

      await agents.install('fast-agent')
      expect(runs[1]).toEqual({
        program: uvxPath,
        args: ['--from', 'fast-agent-acp==0.10.1', 'python', '--version'],
      })
      expect(await readUvxVersion(adaptersDir, 'fast-agent')).toBe('0.10.1')
      expect(agents.status('fast-agent').state).toBe('available')
      expect(agents.status('fast-agent').launchCommand).toContain('uvx fast-agent-acp==0.10.1 -x')
      expect(agents.status('fast-agent').launchCommand).not.toContain('--with')
    } finally {
      await agents.stopAll()
    }
  })

  it('keeps --with agent-client-protocol<1 in Minion Code target update commands and execution', async () => {
    const taskCommands: string[] = []
    const { agents, runs, uvxPath, adaptersDir } = await createUvxManager({
      settings: makeSettings({
        agents: {
          minion: { autoUpdate: false },
        },
      }),
      onStatus: (status) => {
        if (status.id === 'minion' && status.task?.kind === 'update') {
          taskCommands.push(status.task.command)
        }
      },
    })
    try {
      await writeUvxVersion(adaptersDir, 'minion', '0.1.45')
      agents.restoreRegistry({
        version: 1,
        readAt: Date.now(),
        agents: [
          {
            id: 'minion-code',
            version: '0.1.46',
            distribution: { uvx: { package: 'minion-code==0.1.46' } },
          },
        ],
      })
      await agents.list()

      expect(agents.status('minion').update).toEqual({
        adapterVersion: '0.1.46',
        cliVersion: null,
      })

      await agents.update('minion')
      expect(taskCommands[0]).toBe(
        "uvx --from minion-code==0.1.46 --with 'agent-client-protocol<1' python --version",
      )
      expect(runs).toEqual([
        {
          program: uvxPath,
          args: [
            '--from',
            'minion-code==0.1.46',
            '--with',
            'agent-client-protocol<1',
            'python',
            '--version',
          ],
        },
      ])
      expect(await readUvxVersion(adaptersDir, 'minion')).toBe('0.1.46')
      expect(agents.status('minion').launchCommand).toBe(
        "uvx --from minion-code==0.1.46 --with 'agent-client-protocol<1' minion-code acp",
      )
    } finally {
      await agents.stopAll()
    }
  })
})
