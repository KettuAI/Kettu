// Regression tests for #12356: exposing Fast Mode / speed tier in the Bot new-chat
// AgentModelPicker when the selected agent and model support it, hiding it when unsupported
// or outside new-chat mode, and propagating serviceTier into BotChatStart overrides.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { createRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import type { AgentId, ConfigOption } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { UnifiedRail } from '@renderer/features/agents/agent-picker-rail'
import { ROLES_SLOT } from '@renderer/features/agents/rail-tooltip'
import { AgentModelPicker, type AgentChoice } from '@renderer/features/bots/agent-model-picker'
import {
  agentQuotaLine,
  agentTag,
  type AgentQuotaLine,
  type AgentTag,
} from '@renderer/features/session/new-session/agent-tag'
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

describe('#6784 UnifiedRail hover quota tooltip lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('preserves pending 350ms hover timers across re-renders and renders muted, warning, and switch-locked quota lines', () => {
    vi.useFakeTimers()
    const railRef = createRef<HTMLDivElement>()
    const CLAUDE = 'claude-code' as AgentId
    const now = Date.UTC(2026, 11, 21, 12, 0, 0)
    const baseCodex = {
      ...(useAgentsStore.getState().byId[CODEX] as unknown as AgentStatus),
      id: CODEX,
      harnessId: 'codex' as const,
      harnessName: 'Codex',
      name: 'Codex',
      state: 'ready' as const,
      signIn: 'signed-in' as const,
      account: {
        kind: 'account' as const,
        label: 'ChatGPT Plus',
        tier: 'Plus',
        email: 'dev@example.com',
      },
    }
    const claudeStatus = {
      ...baseCodex,
      id: CLAUDE,
      harnessId: 'claude-code' as const,
      harnessName: 'Claude Code',
      name: 'Claude Code',
      account: {
        kind: 'account' as const,
        label: 'Claude Pro',
        tier: 'Pro',
        email: 'pro@example.com',
      },
    }

    const normalLimits: PlanLimit[] = [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 25,
        resetsAt: now + 3_600_000,
        state: 'ok',
        observedAt: now,
      },
    ]
    const warnLimits: PlanLimit[] = [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 94,
        resetsAt: now + 3_600_000,
        state: 'warning',
        observedAt: now,
      },
    ]

    const makeMaps = (codexLimits: readonly PlanLimit[]) => {
      const tags = new Map<AgentId, AgentTag | null>([
        [CODEX, agentTag(baseCodex, { now, view: 'left', limits: codexLimits, model: undefined })],
        [
          CLAUDE,
          agentTag(claudeStatus, { now, view: 'left', limits: warnLimits, model: undefined }),
        ],
      ])
      const quotas = new Map<AgentId, AgentQuotaLine | null>([
        [
          CODEX,
          agentQuotaLine(baseCodex, { now, view: 'left', limits: codexLimits, model: undefined }),
        ],
        [
          CLAUDE,
          agentQuotaLine(claudeStatus, { now, view: 'left', limits: warnLimits, model: undefined }),
        ],
      ])
      return { tags, quotas }
    }

    const renderRail = (opts: {
      agents: readonly AgentStatus[]
      codexLimits?: readonly PlanLimit[]
      switchLocked?: boolean
      lockedAgentId?: AgentId | null
    }) => {
      const { tags, quotas } = makeMaps(opts.codexLimits ?? normalLimits)
      return (
        <UnifiedRail
          railRef={railRef}
          open
          agents={opts.agents}
          viewed={CLAUDE}
          current={CLAUDE}
          switchLocked={opts.switchLocked ?? false}
          lockedAgentId={opts.lockedAgentId ?? null}
          hasRoles={false}
          activeRoleTitle={null}
          tags={tags}
          quotas={quotas}
          hostId={null}
          hostProviders={[]}
          hostProviderConfigs={{}}
          onView={() => {}}
          onFocusList={() => false}
          onManage={() => {}}
        />
      )
    }

    const view = render(renderRail({ agents: [claudeStatus, baseCodex] }))
    const codexBtn = railRef.current!.querySelector<HTMLElement>(`[data-slot-id="${CODEX}"]`)!
    const claudeBtn = railRef.current!.querySelector<HTMLElement>(`[data-slot-id="${CLAUDE}"]`)!
    const tooltip = railRef.current!.querySelector<HTMLElement>('[role="tooltip"]')!

    // Normal (<90%) quota omits the rail alert dot, whereas >=90% warning renders the alert dot.
    expect(codexBtn.querySelector('.kettu-agent-picker__alert')).toBeNull()
    expect(claudeBtn.querySelector('.kettu-agent-picker__alert')?.getAttribute('data-tone')).toBe(
      'attention',
    )

    // Start 350ms hover delay on Codex, then re-render at 150ms with a fresh `agents` array reference.
    fireEvent.pointerEnter(codexBtn, { pointerType: 'mouse' })
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(tooltip.hasAttribute('data-shown')).toBe(false)

    view.rerender(renderRail({ agents: [{ ...claudeStatus }, { ...baseCodex }] }))
    act(() => {
      vi.advanceTimersByTime(210)
    })

    // Pending hover timer survives the re-render and renders normal quota in muted tone (`75%`).
    expect(tooltip.hasAttribute('data-shown')).toBe(true)
    expect(tooltip.getAttribute('aria-hidden')).toBe('false')
    const mutedL3 = tooltip.querySelector<HTMLElement>('.kettu-agent-picker__tip-l3')!
    expect(mutedL3.getAttribute('data-tone')).toBe('muted')
    expect(mutedL3.textContent).toContain('75%')

    // Moving to Claude (>=90% used) renders the warning tone (`6%`) without `data-tone="muted"`.
    const freshClaudeBtn = railRef.current!.querySelector<HTMLElement>(
      `[data-slot-id="${CLAUDE}"]`,
    )!
    fireEvent.pointerEnter(freshClaudeBtn, { pointerType: 'mouse' })
    const warnL3 = tooltip.querySelector<HTMLElement>('.kettu-agent-picker__tip-l3')!
    expect(warnL3.hasAttribute('data-tone')).toBe(false)
    expect(warnL3.textContent).toContain('6%')

    // In `switchLocked` mid-turn state, hovering locked Codex renders both l2 (switch notice) and l3 (quota).
    const freshCodexBtn = railRef.current!.querySelector<HTMLElement>(`[data-slot-id="${CODEX}"]`)!
    fireEvent.pointerEnter(freshCodexBtn, { pointerType: 'mouse' })
    view.rerender(
      renderRail({
        agents: [claudeStatus, baseCodex],
        switchLocked: true,
        lockedAgentId: CLAUDE,
      }),
    )
    const lockedL2 = tooltip.querySelector<HTMLElement>('.kettu-agent-picker__tip-l2')!
    const lockedL3 = tooltip.querySelector<HTMLElement>('.kettu-agent-picker__tip-l3')!
    expect(lockedL2.textContent?.trim().length).toBeGreaterThan(0)
    expect(lockedL3.getAttribute('data-tone')).toBe('muted')
    expect(lockedL3.textContent).toContain('75%')
  })

  it('clears tooltip state when a hovered slot unmounts so remounting does not resurrect a ghost tooltip', () => {
    vi.useFakeTimers()
    const railRef = createRef<HTMLDivElement>()
    const codexStatus = useAgentsStore.getState().byId[CODEX] as unknown as AgentStatus
    const emptyTags = new Map()
    const emptyQuotas = new Map()

    const renderRail = (hasRoles: boolean) => (
      <UnifiedRail
        railRef={railRef}
        open
        agents={[codexStatus]}
        viewed={CODEX}
        current={CODEX}
        switchLocked={false}
        lockedAgentId={null}
        hasRoles={hasRoles}
        activeRoleTitle={null}
        tags={emptyTags}
        quotas={emptyQuotas}
        hostId={null}
        hostProviders={[]}
        hostProviderConfigs={{}}
        onView={() => {}}
        onFocusList={() => false}
        onManage={() => {}}
      />
    )

    const view = render(renderRail(true))
    const rolesBtn = railRef.current!.querySelector<HTMLElement>(`[data-slot-id="${ROLES_SLOT}"]`)!
    const tooltip = railRef.current!.querySelector<HTMLElement>('[role="tooltip"]')!

    fireEvent.pointerEnter(rolesBtn, { pointerType: 'mouse' })
    act(() => {
      vi.advanceTimersByTime(360)
    })
    expect(tooltip.hasAttribute('data-shown')).toBe(true)
    expect(tooltip.getAttribute('aria-hidden')).toBe('false')

    // Unmount the hovered Roles slot while the pointer stays inside the rail.
    view.rerender(renderRail(false))
    expect(tooltip.hasAttribute('data-shown')).toBe(false)
    expect(tooltip.getAttribute('aria-hidden')).toBe('true')

    // Remount the Roles slot without a new hover: tooltip must stay hidden (no ghost tooltip).
    view.rerender(renderRail(true))
    expect(tooltip.hasAttribute('data-shown')).toBe(false)
    expect(tooltip.getAttribute('aria-hidden')).toBe('true')

    // Hovering the remounted slot opens the tooltip cleanly again.
    const remountedRolesBtn = railRef.current!.querySelector<HTMLElement>(
      `[data-slot-id="${ROLES_SLOT}"]`,
    )!
    fireEvent.pointerEnter(remountedRolesBtn, { pointerType: 'mouse' })
    act(() => {
      vi.advanceTimersByTime(360)
    })
    expect(tooltip.hasAttribute('data-shown')).toBe(true)
    expect(tooltip.getAttribute('aria-hidden')).toBe('false')
  })
})
