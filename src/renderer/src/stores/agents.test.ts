// 验证渲染层 agentName() 对默认智能体与新增智能体自定义名称的解析与回退。

import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { agentName, useAgentsStore } from './agents'
import { useSettingsStore } from './settings'

afterEach(() => {
  useAgentsStore.setState({ byId: {}, order: [], hosts: {}, hostsLoaded: {} })
  useSettingsStore.setState({ settings: structuredClone(DEFAULT_SETTINGS) })
})

describe('agentName fallback with custom default agent names', () => {
  it('reads custom name for default and added agents from local settings before statuses load', () => {
    useSettingsStore.setState({
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        agents: {
          'claude-code': { enabled: true, name: 'Claude 主号' },
        },
        addedAgents: [
          {
            id: 'claude-code~work',
            name: 'Claude 工作号',
            configDir: '/tmp/claude-work',
            created: true,
          },
        ],
      },
    })

    expect(agentName('claude-code')).toBe('Claude 主号')
    expect(agentName('claude-code~work')).toBe('Claude 工作号')
    expect(agentName('codex')).toBe('Codex')
    // 远端主机未加载状态时不会误用本机 settings 名称。
    expect(agentName('claude-code', 'remote-host-1')).toBe('Claude Code')
  })

  it('prefers live AgentStatus.name over settings fallback', () => {
    useSettingsStore.setState({
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        agents: {
          'claude-code': { enabled: true, name: '旧名' },
        },
      },
    })
    useAgentsStore.setState({
      byId: {
        'claude-code': {
          id: 'claude-code',
          name: '新名',
          harnessId: 'claude-code',
          harnessName: 'Claude Code',
          isDefault: true,
        } as AgentStatus,
      },
      order: ['claude-code'],
    })

    expect(agentName('claude-code')).toBe('新名')
  })
})
