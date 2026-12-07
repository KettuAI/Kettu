// 验证 AgentManager 对默认智能体自定义名称的初始化、热更新广播以及移除后回退。

import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from './agents'
import { CLAUDE_CODE } from './agents/claude-code'
import { Diagnostics } from './diagnostics'
import { parseRegistry } from './registry'
import { EnvironmentService } from './shell-env'
import { tempFolder } from './testing/temp'

function makeSettings(agents: HostSettings['agents']): HostSettings {
  return {
    locale: 'zh-CN',
    initialSetupDone: true,
    agents,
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

describe('AgentManager default agent custom name', () => {
  it('loads custom name at startup, updates and emits on rename, and falls back when cleared', async () => {
    const root = await tempFolder('kettu-default-rename-')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    let current = makeSettings({
      'claude-code': { enabled: true, name: 'Claude 初始名' },
    })
    const emitted: AgentStatus[] = []

    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '', HOME: root },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.14.0',
          npmPath: '/usr/bin/npm',
          nodePath: process.execPath,
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('unexpected launch')
        },
      },
      settings: () => current,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: path.join(root, 'adapters'),
      bundled: { registry: parseRegistry({ agents: [] })!, kettu: new Map(), manifest: null },
      drivers: {},
      status: (status) => {
        emitted.push(status)
      },
      processes: () => {},
      authCommands: () => {},
    })

    try {
      // 启动时即反映 settings.agents['claude-code'].name。
      expect(agents.name('claude-code')).toBe('Claude 初始名')
      expect(agents.statuses().find((s) => s.id === 'claude-code')?.name).toBe('Claude 初始名')

      // 重命名默认智能体后立即更新槽位名称并广播新状态。
      const prev = current
      current = makeSettings({
        'claude-code': { enabled: true, name: 'Claude 主号' },
      })
      emitted.length = 0
      await agents.settingsChanged(prev, current)
      expect(agents.name('claude-code')).toBe('Claude 主号')
      expect(emitted.at(-1)?.name).toBe('Claude 主号')
      expect(emitted.at(-1)?.harnessName).toBe('Claude Code')
      expect(emitted.at(-1)?.isDefault).toBe(true)

      // 清除自定义名后自动回退为 Harness 原名。
      const prev2 = current
      current = makeSettings({
        'claude-code': { enabled: true },
      })
      await agents.settingsChanged(prev2, current)
      expect(agents.name('claude-code')).toBe('Claude Code')
      expect(agents.statuses().find((s) => s.id === 'claude-code')?.name).toBe('Claude Code')
    } finally {
      await agents.stopAll()
    }
  })
})
