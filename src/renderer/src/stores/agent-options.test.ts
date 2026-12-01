import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentOptions } from '@shared/agent-host'
import type { ConfigOption } from '@shared/thread'

vi.mock('@renderer/lib/host', () => ({
  host: vi.fn(),
  hostAt: vi.fn(),
}))

import {
  clearModePick,
  pickOption,
  picksOf,
  receiveAgentOptions,
  useAgentOptionsStore,
} from './agent-options'

const select = (
  id: string,
  category: ConfigOption['category'],
  value: string,
  values: string[],
): ConfigOption => ({
  id,
  name: id,
  category,
  type: 'select',
  value,
  choices: values.map((v) => ({ value: v, name: v })),
})

describe('agent-options store mode picks', () => {
  beforeEach(() => {
    useAgentOptionsStore.setState({
      byId: {},
      loaded: true,
      hosts: {},
      error: null,
      picks: {},
      prepared: null,
      firstReads: {},
    })
  })

  it('clears only permission mode picks while preserving model picks', () => {
    const claudeOptions: AgentOptions = {
      agentId: 'claude-code',
      config: [
        select('model', 'model', 'sonnet', ['sonnet', 'opus']),
        select('mode', 'mode', 'default', ['default', 'bypassPermissions']),
      ],
      levels: {},
      remembered: {},
      observedAt: 1,
    }
    receiveAgentOptions(claudeOptions)
    pickOption(null, 'claude-code', 'model', 'opus')
    pickOption(null, 'claude-code', 'mode', 'bypassPermissions')

    clearModePick(null, 'claude-code')
    expect(picksOf(useAgentOptionsStore.getState(), null, 'claude-code')).toEqual({ model: 'opus' })

    // Clearing when only a mode pick exists removes the agent entry cleanly.
    pickOption(null, 'codex', 'mode', 'agent-full-access')
    clearModePick(null, 'codex')
    expect(picksOf(useAgentOptionsStore.getState(), null, 'codex')).toBeUndefined()
  })

  it('clears mode pick for synthetic legacy mode ids on unranked harnesses', () => {
    const geminiOptions: AgentOptions = {
      agentId: 'gemini',
      config: [
        select('model', 'model', 'pro', ['pro']),
        select('__mode', 'mode', 'ask', ['ask', 'auto']),
      ],
      levels: {},
      remembered: {},
      observedAt: 1,
    }
    receiveAgentOptions(geminiOptions)
    pickOption(null, 'gemini', 'model', 'pro')
    pickOption(null, 'gemini', '__mode', 'auto')

    clearModePick(null, 'gemini')
    expect(picksOf(useAgentOptionsStore.getState(), null, 'gemini')).toEqual({ model: 'pro' })
  })
})
