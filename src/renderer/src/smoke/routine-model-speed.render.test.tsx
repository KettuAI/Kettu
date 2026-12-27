import { cleanup, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentOptions } from '@shared/agent-host'
import type { AgentId, ConfigOption } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ModelWords } from '@renderer/features/agents/model-words'
import RoutinePage from '@renderer/features/routines/routine-page'
import { resolveButtonSpeed } from '@renderer/features/session/new-session/button-labels'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useAgentsStore } from '@renderer/stores/agents'
import { useRoutinesStore } from '@renderer/stores/routines'
import { mountGuard, seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

const ROUTINE_ID = 'r-000000000001'
const CODEX_ID = 'codex' as AgentId

function makeServiceTierOption(
  value: string,
  { chineseNames = false }: { chineseNames?: boolean } = {},
): ConfigOption {
  return {
    id: 'service-tier',
    name: chineseNames ? '速度' : 'Speed',
    category: 'model_config',
    type: 'select',
    value,
    choices: [
      { value: 'default', name: chineseNames ? '标准' : 'Standard' },
      { value: 'priority', name: chineseNames ? '快速' : 'Fast' },
      { value: 'ultrafast', name: chineseNames ? '极速' : 'Ultrafast' },
    ],
  }
}

function makeFastBoolOption(
  value: boolean | 'default',
  defaultValue?: boolean | null,
): ConfigOption {
  return {
    id: 'fast-mode',
    name: 'Fast mode',
    category: 'model_config',
    type: 'boolean',
    value,
    ...(defaultValue !== undefined ? { defaultValue } : {}),
  }
}

function seedCodexRoutineOptions({
  serviceTierDefault = 'default',
  fastModeDefault = false,
  chineseNames = false,
  gateway = true,
  routineOptions = [],
}: {
  serviceTierDefault?: string
  fastModeDefault?: boolean | 'default'
  chineseNames?: boolean
  gateway?: boolean
  routineOptions?: { id: string; value: string | boolean }[]
} = {}): void {
  const modelOpt: ConfigOption = {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'gpt-6.1-sol',
    choices: [
      {
        value: 'gpt-6.1-sol',
        name: 'GPT-6.1 Sol',
        ...(gateway ? { description: 'via acme-relay' } : {}),
      },
      {
        value: 'gpt-6.3-astra',
        name: 'GPT-6.3 Astra',
        ...(gateway ? { description: 'via acme-relay' } : {}),
      },
      {
        value: 'gpt-5-mini',
        name: 'GPT-5 Mini',
        ...(gateway ? { description: 'via acme-relay' } : {}),
      },
    ],
  }
  const effortOpt: ConfigOption = {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    value: 'medium',
    choices: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  }
  const serviceTierOpt = makeServiceTierOption(serviceTierDefault, { chineseNames })
  const fastModeOpt = makeFastBoolOption(fastModeDefault)

  const entry: AgentOptions = {
    agentId: CODEX_ID,
    config: [modelOpt, effortOpt, serviceTierOpt],
    levels: {
      'gpt-6.1-sol': effortOpt,
      'gpt-6.3-astra': effortOpt,
    },
    noLevels: ['gpt-5-mini'],
    speeds: {
      'gpt-6.1-sol': serviceTierOpt,
      'gpt-6.3-astra': fastModeOpt,
    },
    noSpeeds: ['gpt-5-mini'],
    remembered: {},
    observedAt: 1,
  }

  useAgentsStore.setState((s) => ({
    byId: {
      ...s.byId,
      [CODEX_ID]: {
        ...s.byId[CODEX_ID]!,
        name: 'Codex',
        account: gateway ? { kind: 'gateway', label: 'acme-relay' } : null,
      },
    },
  }))

  useAgentOptionsStore.setState({
    byId: { [CODEX_ID]: entry },
    loaded: true,
    picks: {},
    prepared: null,
  })

  useRoutinesStore.setState((s) => ({
    byId: {
      ...s.byId,
      [ROUTINE_ID]: {
        ...s.byId[ROUTINE_ID]!,
        agentId: CODEX_ID,
        options: routineOptions,
      },
    },
  }))
}

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  useAgentOptionsStore.setState({ byId: {}, loaded: false, picks: {}, prepared: null })
  guard.restore()
})

describe('Routine collapsed agent/model speed tier display (#11574)', () => {
  it('surfaces Fast in the collapsed Routine button via ModelWords with origin after Fast', async () => {
    seedCodexRoutineOptions({
      routineOptions: [
        { id: 'model', value: 'gpt-6.1-sol' },
        { id: 'reasoning_effort', value: 'medium' },
        { id: 'service-tier', value: 'priority' },
      ],
    })

    render(
      <TooltipProvider>
        <RoutinePage routineId={ROUTINE_ID} example={null} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('routine page with Fast tier')

    const trigger = screen.getByRole('combobox', { name: 'Agent and model' })
    const modelWords = trigger.querySelector('.kmp-model-words')
    expect(modelWords).not.toBeNull()
    expect(modelWords?.getAttribute('title')).toBe('GPT-6.1 Sol Medium · Fast · Acme-relay')

    const speed = trigger.querySelector('[data-model-speed]')
    const origin = trigger.querySelector('.kmp-prov')
    expect(speed?.textContent).toBe('· Fast')
    expect(origin?.textContent).toBe('· Acme-relay')
    expect(speed?.className).toContain('shrink-0')
    expect(
      speed &&
        origin &&
        Boolean(speed.compareDocumentPosition(origin) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true)
  })

  it('omits standard/default speed when standard, but displays Fast when Follow default resolves to Fast', async () => {
    seedCodexRoutineOptions({
      serviceTierDefault: 'default',
      routineOptions: [
        { id: 'model', value: 'gpt-6.1-sol' },
        { id: 'reasoning_effort', value: 'medium' },
      ],
    })

    const { unmount } = render(
      <TooltipProvider>
        <RoutinePage routineId={ROUTINE_ID} example={null} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    const standardTrigger = screen.getByRole('combobox', { name: 'Agent and model' })
    expect(standardTrigger.querySelector('[data-model-speed]')).toBeNull()
    expect(standardTrigger.textContent).not.toContain('Fast')
    expect(standardTrigger.textContent).not.toContain('Standard')
    unmount()

    // No explicit routine speed option ("Follow default"), while agent default resolves to Fast.
    seedCodexRoutineOptions({
      serviceTierDefault: 'priority',
      routineOptions: [
        { id: 'model', value: 'gpt-6.1-sol' },
        { id: 'reasoning_effort', value: 'medium' },
      ],
    })

    render(
      <TooltipProvider>
        <RoutinePage routineId={ROUTINE_ID} example={null} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    const fastDefaultTrigger = screen.getByRole('combobox', { name: 'Agent and model' })
    expect(fastDefaultTrigger.querySelector('[data-model-speed]')?.textContent).toBe('· Fast')
  })

  it('keeps the English token Fast untranslated in Chinese UI for both select and boolean options', async () => {
    applyLanguage('zh-CN')
    seedCodexRoutineOptions({
      chineseNames: true,
      routineOptions: [
        { id: 'model', value: 'gpt-6.1-sol' },
        { id: 'reasoning_effort', value: 'medium' },
        { id: 'service-tier', value: 'priority' },
      ],
    })

    const { unmount } = render(
      <TooltipProvider>
        <RoutinePage routineId={ROUTINE_ID} example={null} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('routine page zh-CN select Fast')

    const selectTrigger = screen.getByRole('combobox', { name: '智能体和模型' })
    const selectSpeed = selectTrigger.querySelector('[data-model-speed]')
    expect(selectSpeed?.textContent).toBe('· Fast')
    expect(selectTrigger.textContent).not.toContain('快速')
    unmount()

    // Boolean fast-mode toggle on 6.3 Astra in Chinese UI also renders untranslated Fast.
    seedCodexRoutineOptions({
      chineseNames: true,
      routineOptions: [
        { id: 'model', value: 'gpt-6.3-astra' },
        { id: 'fast-mode', value: true },
      ],
    })

    render(
      <TooltipProvider>
        <RoutinePage routineId={ROUTINE_ID} example={null} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('routine page zh-CN boolean Fast')

    const boolTrigger = screen.getByRole('combobox', { name: '智能体和模型' })
    expect(boolTrigger.querySelector('[data-model-speed]')?.textContent).toBe('· Fast')
    expect(boolTrigger.textContent).not.toContain('快速')
  })

  it('handles boolean defaultValue inheritance, ultrafast, uncached fallback, and noSpeeds models', () => {
    expect(resolveButtonSpeed([makeFastBoolOption('default', true)])).toBe('Fast')
    expect(resolveButtonSpeed([makeFastBoolOption('default', false)])).toBeNull()
    expect(resolveButtonSpeed([makeFastBoolOption('default', null)])).toBeNull()
    expect(resolveButtonSpeed([makeFastBoolOption(true)])).toBe('Fast')
    expect(resolveButtonSpeed([makeFastBoolOption(false)])).toBeNull()

    expect(resolveButtonSpeed([makeServiceTierOption('default')])).toBeNull()
    expect(resolveButtonSpeed([makeServiceTierOption('priority')])).toBe('Fast')
    expect(resolveButtonSpeed([makeServiceTierOption('priority', { chineseNames: true })])).toBe(
      'Fast',
    )
    expect(resolveButtonSpeed([makeServiceTierOption('ultrafast')])).toBe('Ultrafast')

    // Uncached config falls back to saved option values.
    expect(resolveButtonSpeed(null, { 'service-tier': 'priority' })).toBe('Fast')
    expect(resolveButtonSpeed(null, { 'service-tier': 'default' })).toBeNull()
    expect(resolveButtonSpeed(null, { 'fast-mode': true })).toBe('Fast')
    expect(resolveButtonSpeed(null, { 'fast-mode': false })).toBeNull()

    // Loaded config for a model without speed options never leaks stale values.
    expect(
      resolveButtonSpeed(
        [{ id: 'model', name: 'Model', category: 'model', type: 'select', value: 'gpt-5-mini' }],
        { 'service-tier': 'priority' },
      ),
    ).toBeNull()
  })

  it('renders ModelWords with non-shrinking speed and full hover title', () => {
    const { container } = render(
      <ModelWords
        name="GPT-6.1 Sol"
        effort="Medium"
        speed="Fast"
        origin={{ source: 'acme-relay', upstream: '' }}
      />,
      guard.rootOptions,
    )
    const root = container.querySelector('.kmp-model-words')
    expect(root?.getAttribute('title')).toBe('GPT-6.1 Sol Medium · Fast · acme-relay')
    expect(root?.querySelector('[data-model-speed]')?.textContent).toBe('· Fast')
    expect(root?.querySelector('.kmp-prov')?.textContent).toBe('· acme-relay')
  })
})
