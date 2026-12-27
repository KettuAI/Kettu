// Regression tests for #12356: exposing Fast Mode / speed tier in the Bot new-chat
// AgentModelPicker when the selected agent and model support it, hiding it when unsupported
// or outside new-chat mode, and propagating serviceTier into BotChatStart overrides.

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { AgentModelPicker, type AgentChoice } from '@renderer/features/bots/agent-model-picker'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useAgentsStore } from '@renderer/stores/agents'
import { botChatStartOverride, resolveBotEmptyStart } from '@renderer/stores/bots'
import { seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

const CODEX = 'codex' as AgentId

const FAST_BOOLEAN_OPT: ConfigOption = {
  id: 'fast-mode',
  name: 'Fast mode',
  category: 'model_config',
  type: 'boolean',
  value: false,
}

const MODEL_OPT: ConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  value: 'gpt-5.4',
  choices: [
    { value: 'gpt-5.4', name: 'GPT-5.4' },
    { value: 'gpt-5.3-mini', name: 'GPT-5.3 Mini' },
  ],
}

beforeEach(() => {
  document.documentElement.dataset.reduceMotion = 'always'
  applyLanguage('en')
  seedStores()
  useAgentsStore.setState((s) => ({
    ...s,
    loaded: true,
    order: [CODEX],
    byId: {
      ...s.byId,
      [CODEX]: {
        ...(s.byId[CODEX] ?? {
          id: CODEX,
          harnessId: 'codex',
          harnessName: 'Codex',
          name: 'Codex',
          state: 'ready',
          disabled: false,
          cli: true,
          capabilities: {},
          account: { kind: 'account', label: 'Pro' },
        }),
        state: 'ready',
        disabled: false,
      } as never,
    },
  }))
  useAgentOptionsStore.setState({
    loaded: true,
    byId: {
      [CODEX]: {
        agentId: CODEX,
        config: [MODEL_OPT, FAST_BOOLEAN_OPT],
        levels: {},
        speeds: { 'gpt-5.4': FAST_BOOLEAN_OPT },
        noSpeeds: ['gpt-5.3-mini'],
        remembered: {},
        observedAt: 1,
      },
    },
    hosts: {},
    firstReads: {},
  })
})

afterEach(() => {
  cleanup()
  useAgentOptionsStore.setState({ loaded: false, byId: {}, hosts: {}, firstReads: {} })
})

describe('#12356 Bot new-chat AgentModelPicker Fast Mode toggle', () => {
  it('shows Fast mode toggle when allowServiceTier is set and selected model supports it, and updates serviceTier', async () => {
    const onChange = vi.fn<(next: AgentChoice) => void>()
    render(
      <TooltipProvider>
        <AgentModelPicker
          hostId={null}
          owner="Dev Bot"
          allowServiceTier
          value={{ agentId: CODEX, model: 'gpt-5.4', effort: null, serviceTier: null }}
          onChange={onChange}
        />
      </TooltipProvider>,
    )
    await settle()

    // Open the picker popover.
    fireEvent.click(screen.getByRole('button'))
    await settle()

    const fastSwitch = screen.getByRole('switch', { name: /Fast mode/i })
    expect(fastSwitch.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(fastSwitch)
    expect(onChange).toHaveBeenCalledWith({
      agentId: CODEX,
      model: 'gpt-5.4',
      effort: null,
      serviceTier: 'fast',
    })
  })

  it('hides Fast mode toggle when selected model is in noSpeeds or allowServiceTier is false', async () => {
    const onChange = vi.fn()
    const unsupported = render(
      <TooltipProvider>
        <AgentModelPicker
          hostId={null}
          owner="Dev Bot"
          allowServiceTier
          value={{ agentId: CODEX, model: 'gpt-5.3-mini', effort: null, serviceTier: null }}
          onChange={onChange}
        />
      </TooltipProvider>,
    )
    await settle()
    fireEvent.click(screen.getByRole('button'))
    await settle()
    expect(screen.queryByRole('switch', { name: /Fast mode/i })).toBeNull()
    unsupported.unmount()

    // Without allowServiceTier (e.g. Bot settings), Fast mode stays hidden even on gpt-5.4.
    render(
      <TooltipProvider>
        <AgentModelPicker
          hostId={null}
          owner="Dev Bot"
          value={{ agentId: CODEX, model: 'gpt-5.4', effort: null }}
          onChange={onChange}
        />
      </TooltipProvider>,
    )
    await settle()
    fireEvent.click(screen.getByRole('button'))
    await settle()
    expect(screen.queryByRole('switch', { name: /Fast mode/i })).toBeNull()
  })

  it('includes serviceTier in botChatStartOverride only when explicitly set', () => {
    const bot = { agentId: CODEX, model: 'gpt-5.4', effort: null }
    const defaultStart = resolveBotEmptyStart(bot, null)
    expect(botChatStartOverride(bot, defaultStart)).toBeUndefined()

    const fastStart = { ...defaultStart, serviceTier: 'fast' }
    expect(botChatStartOverride(bot, fastStart)).toEqual({
      agentId: CODEX,
      model: 'gpt-5.4',
      effort: null,
      serviceTier: 'fast',
    })
  })
})
