import { act, cleanup, render, waitFor } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption, SessionProviderView, SessionView } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Composer } from '@renderer/features/session/composer/composer'
import { clearDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useAgentProvidersStore } from '@renderer/stores/agent-providers'
import {
  dropStagedSwitch,
  setPendingSwitch,
  setProviderSwitch,
  useAgentSwitchStore,
} from '@renderer/stores/agent-switch'
import { useAgentsStore } from '@renderer/stores/agents'
import { useThreadsStore } from '@renderer/stores/threads'
import { seedStores, settle } from './fixtures'

const SESSION = 'finished'
const CODEX = 'codex' as AgentId
const DEEPSEEK: SessionProviderView = { providerId: 'deepseek', protocol: 'responses', model: 'v4' }
const GLM: SessionProviderView = { providerId: 'glm', protocol: 'responses', model: 'glm-5' }

// As in the other composer tests: the editor must not hear of its own update.
document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())
MotionGlobalConfig.skipAnimations = true

let calls: { method: string; params: unknown }[] = []
let requestOverride: ((method: string, params: unknown) => Promise<unknown> | undefined) | null =
  null
const sent = () =>
  calls.map((call) => call.method).filter((m) => /^sessions\.(queue|switchAgent)$/.test(m))

function setSession(changes: Partial<SessionView>, order: string[] = []): void {
  useThreadsStore.setState(
    () =>
      ({
        replicas: {
          [SESSION]: {
            state: {
              order,
              byId: {},
              session: {
                id: SESSION,
                agentId: CODEX,
                projectPath: '/Users/me/code/app',
                status: 'ready',
                origin: 'user',
                parentId: null,
                title: 'App',
                commands: [],
                config: [],
                queue: [],
                ...changes,
              },
            },
          },
        },
      }) as never,
  )
}

/** The official login, picked for the next message. */
function stageOwnSignIn(): void {
  setProviderSwitch(SESSION, {
    target: { kind: 'official' },
    targetProviderName: 'ChatGPT',
    targetModel: 'gpt-5.9',
    mode: 'handoff',
    reason: 'official-boundary',
    previousTarget: {
      kind: 'provider',
      providerId: DEEPSEEK.providerId,
      protocol: 'responses',
      model: DEEPSEEK.model,
    },
    previousModelValue: DEEPSEEK.model,
  })
}

async function open(): Promise<void> {
  render(
    <TooltipProvider>
      <Composer sessionId={SESSION} agentName="Codex" trayAgentId={CODEX} trayHostId={null} />
    </TooltipProvider>,
  )
  await settle()
}

const pressSend = () =>
  act(async () => {
    document.querySelector<HTMLButtonElement>('[data-kettu-slot="composer-send"]')!.click()
  })

beforeEach(() => {
  document.documentElement.dataset.reduceMotion = 'always'
  applyLanguage('en')
  calls = []
  requestOverride = null
  const api = window.kettu as unknown as Record<string, unknown>
  api.agents = new Proxy({} as Record<PropertyKey, unknown>, {
    get: (_target, key) =>
      key === 'request'
        ? (method: string, params: unknown) => {
            calls.push({ method, params })
            return requestOverride?.(method, params) ?? new Promise(() => {})
          }
        : () => () => {},
  })
  seedStores()
  setSession({ provider: DEEPSEEK })
  writeDraft(SESSION, 'Fix the build')
})

afterEach(() => {
  cleanup()
  dropStagedSwitch(SESSION)
  clearDraft(SESSION)
  useAgentOptionsStore.setState({ loaded: false, byId: {}, hosts: {}, firstReads: {} })
  useAgentProvidersStore.setState({ byHost: {} })
})

describe('the last choice of a provider wins (#9781)', () => {
  it('hands over to the own sign-in while that is the last one', async () => {
    await open()
    act(stageOwnSignIn)
    await pressSend()
    expect(sent()).toEqual(['sessions.switchAgent'])
    expect(calls.at(-1)?.params).toMatchObject({ provider: null })
  })

  it('sends on the provider picked in the notice after it', async () => {
    await open()
    act(stageOwnSignIn)
    // What the limit notice does for a pick of the same agent; the host then reports nothing new.
    act(() => dropStagedSwitch(SESSION))
    await pressSend()
    expect(sent()).toEqual(['sessions.queue'])
  })

  it('drops a staged switch when another device picks a provider', async () => {
    await open()
    act(() => {
      stageOwnSignIn()
      setPendingSwitch(SESSION, { agentId: 'claude-code' as AgentId, values: {}, summarize: false })
    })
    act(() => setSession({ provider: GLM }))
    expect(useAgentSwitchStore.getState()).toMatchObject({ pending: {}, providers: {} })
    await pressSend()
    expect(sent()).toEqual(['sessions.queue'])
  })
})

describe('handoff to the own account (#11264)', () => {
  it('sends the chosen model value while keeping its display name in the notice', async () => {
    const modelOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-5.8-codex',
      choices: [
        { value: 'gpt-5.8-codex', name: 'GPT-5.8 Codex' },
        { value: 'gpt-5.9-codex', name: 'GPT-5.9 Codex' },
      ],
    }
    useAgentOptionsStore.setState({
      loaded: true,
      byId: {
        [CODEX]: {
          agentId: CODEX,
          config: [modelOption],
          remembered: {},
          levels: {},
          observedAt: 1,
        },
      },
    })
    useAgentProvidersStore.setState({
      byHost: { __local__: { providers: [], configs: {}, loaded: true, loading: false } },
    })
    setSession({ provider: DEEPSEEK, config: [modelOption] }, ['u1'])

    await open()
    await act(async () => {
      document.querySelector<HTMLButtonElement>('.ui-mdpc__trigger')!.click()
    })
    const choice = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.getAttribute('aria-label')?.startsWith('GPT-5.9 Codex'),
    )
    expect(choice).toBeDefined()
    await act(async () => {
      choice!.click()
    })

    const noticeText = [...document.querySelectorAll('[role="status"]')]
      .map((el) => el.textContent ?? '')
      .join('\n')
    expect(noticeText).toContain('GPT-5.9 Codex')
    expect(noticeText).not.toContain('gpt-5.9-codex')

    await pressSend()
    expect(sent()).toEqual(['sessions.switchAgent'])
    expect(calls.at(-1)?.params).toMatchObject({
      provider: null,
      options: { model: 'gpt-5.9-codex' },
    })
  })
})

describe('handoff from a closed session (#11332)', () => {
  const modelOption: ConfigOption = {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'gpt-5.8-codex',
    choices: [
      { value: 'gpt-5.8-codex', name: 'GPT-5.8 Codex' },
      { value: 'gpt-5.9-codex', name: 'GPT-5.9 Codex' },
    ],
  }

  function seedClosedOptions(): void {
    useAgentOptionsStore.setState({
      loaded: true,
      byId: {
        [CODEX]: {
          agentId: CODEX,
          config: [modelOption],
          remembered: {},
          levels: {},
          observedAt: 1,
        },
      },
    })
    useAgentProvidersStore.setState({
      byHost: { __local__: { providers: [], configs: {}, loaded: true, loading: false } },
    })
  }

  it('sends the chosen own model option from a closed session with empty config, with or without a pending role', async () => {
    seedClosedOptions()
    setSession({ status: 'closed', provider: DEEPSEEK, config: [] }, ['u1'])

    await open()
    await act(async () => {
      document.querySelector<HTMLButtonElement>('.ui-mdpc__trigger')!.click()
    })
    const choice = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.getAttribute('aria-label')?.startsWith('GPT-5.9 Codex'),
    )
    expect(choice).toBeDefined()
    await act(async () => {
      choice!.click()
    })

    await pressSend()
    expect(sent()).toEqual(['sessions.switchAgent'])
    expect(calls.at(-1)?.params).toMatchObject({
      provider: null,
      options: { model: 'gpt-5.9-codex' },
    })

    // Pending role on the same closed session must also carry the chosen own model option.
    calls = []
    cleanup()
    dropStagedSwitch(SESSION)
    writeDraft(SESSION, 'Review this')
    requestOverride = (method) => {
      if (method === 'sessions.runningWork') return Promise.resolve({ sessions: [], failures: [] })
      return undefined
    }
    setSession({ status: 'closed', provider: DEEPSEEK, config: [] }, ['u1'])
    setPendingSwitch(SESSION, {
      agentId: CODEX,
      values: {},
      summarize: false,
      role: { ref: 'reviewer', title: 'Reviewer' },
    })

    await open()
    await act(async () => {
      document.querySelector<HTMLButtonElement>('.ui-mdpc__trigger')!.click()
    })
    const roleChoice = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.getAttribute('aria-label')?.startsWith('GPT-5.9 Codex'),
    )
    expect(roleChoice).toBeDefined()
    await act(async () => {
      roleChoice!.click()
    })

    await pressSend()
    await settle()
    expect(sent()).toEqual(['sessions.switchAgent'])
    expect(calls.at(-1)?.params).toMatchObject({
      provider: null,
      role: 'reviewer',
      options: { model: 'gpt-5.9-codex' },
    })
  })

  it('sends the chosen own model for Codex without turns when live config lists only the provider model', async () => {
    seedClosedOptions()
    requestOverride = (method) => {
      if (method === 'sessions.setProvider') {
        return Promise.resolve({ applied: 'in-place', provider: null, pending: false })
      }
      if (method === 'sessions.setConfigOption') return Promise.resolve()
      return undefined
    }
    const providerOnlyModel: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: DEEPSEEK.model,
      choices: [{ value: DEEPSEEK.model, name: 'DeepSeek V4' }],
    }
    setSession({ status: 'closed', provider: DEEPSEEK, config: [providerOnlyModel] }, [])

    await open()
    await act(async () => {
      document.querySelector<HTMLButtonElement>('.ui-mdpc__trigger')!.click()
    })
    await act(async () => {
      ;[...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((el) => el.getAttribute('aria-label')?.startsWith('GPT-5.9 Codex'))!
        .click()
    })
    await settle()
    expect(calls.filter((c) => c.method === 'sessions.setProvider')).toHaveLength(1)
    expect(calls.filter((c) => c.method === 'sessions.setConfigOption')).toEqual([
      {
        method: 'sessions.setConfigOption',
        params: { sessionId: SESSION, optionId: 'model', value: 'gpt-5.9-codex' },
      },
    ])
  })

  it('sends the chosen own model for a same-protocol agent with empty config and shows host refusals', async () => {
    seedClosedOptions()
    const OPENCODE = 'opencode' as AgentId
    const opencodeModel: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'openai/gpt-5',
      choices: [
        { value: 'openai/gpt-5', name: 'GPT-5' },
        { value: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
      ],
    }
    useAgentsStore.setState((s) => ({
      ...s,
      order: s.order.includes(OPENCODE) ? s.order : [...s.order, OPENCODE],
      byId: {
        ...s.byId,
        [OPENCODE]: {
          ...s.byId[CODEX]!,
          id: OPENCODE,
          harnessId: 'opencode',
          harnessName: 'OpenCode',
          name: 'OpenCode',
        },
      },
    }))
    useAgentOptionsStore.setState((s) => ({
      ...s,
      loaded: true,
      byId: {
        ...s.byId,
        [OPENCODE]: {
          agentId: OPENCODE,
          config: [opencodeModel],
          remembered: {},
          levels: {},
          observedAt: 1,
        },
      },
    }))
    requestOverride = (method) => {
      if (method === 'sessions.setProvider') {
        return Promise.resolve({ applied: 'next-turn', provider: null, pending: false })
      }
      if (method === 'sessions.setConfigOption') {
        return Promise.reject(new Error('Model not allowed'))
      }
      return undefined
    }
    setSession({ agentId: OPENCODE, status: 'closed', provider: DEEPSEEK, config: [] }, ['u1'])

    render(
      <TooltipProvider>
        <Composer
          sessionId={SESSION}
          agentName="OpenCode"
          trayAgentId={OPENCODE}
          trayHostId={null}
        />
      </TooltipProvider>,
    )
    await settle()
    await act(async () => {
      document.querySelector<HTMLButtonElement>('.ui-mdpc__trigger')!.click()
    })
    await act(async () => {
      ;[...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((el) => el.getAttribute('aria-label')?.startsWith('Claude Sonnet 4'))!
        .click()
    })
    await settle()
    expect(calls.filter((c) => c.method === 'sessions.setProvider')).toEqual([
      {
        method: 'sessions.setProvider',
        params: { sessionId: SESSION, provider: null, sameProtocol: true },
      },
    ])
    expect(calls.filter((c) => c.method === 'sessions.setConfigOption')).toEqual([
      {
        method: 'sessions.setConfigOption',
        params: { sessionId: SESSION, optionId: 'model', value: 'anthropic/claude-sonnet-4' },
      },
    ])
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Model not allowed')
  })
})

describe('staged own model on the button and picker (#11333)', () => {
  it('shows the staged model, source, effort, speed, and context on the trigger and menu, and updates on re-pick, undo, and send', async () => {
    const modelOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-5.8-codex',
      choices: [
        { value: 'gpt-5.8-codex', name: 'GPT-5.8 Codex' },
        { value: 'gpt-5.9-codex', name: 'GPT-5.9 Codex' },
      ],
    }
    const baseEffort: ConfigOption = {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      value: 'medium',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
      ],
    }
    const stagedEffort: ConfigOption = {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      value: 'xhigh',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra high' },
      ],
    }
    const stagedSpeed: ConfigOption = {
      id: 'service-tier',
      name: 'Speed',
      category: 'model_config',
      type: 'select',
      value: 'fast',
      choices: [
        { value: 'default', name: 'Standard' },
        { value: 'fast', name: 'Fast' },
      ],
    }
    const contextOption: ConfigOption = {
      id: 'context_window',
      name: 'Context window',
      category: 'model_config',
      type: 'select',
      value: '1m',
      choices: [
        { value: '200k', name: '200K' },
        { value: '1m', name: '1M' },
      ],
    }
    const provider = {
      id: DEEPSEEK.providerId,
      name: 'DeepSeek',
      icon: 'deepseek',
      kind: 'preset',
      presetId: 'deepseek',
      followPresetUpdates: true,
      isLocal: false,
      endpoints: { responses: 'https://api.deepseek.example/v1' },
      authKind: 'bearer',
      headers: {},
      key: { set: true },
      currency: null,
      balanceSpec: null,
      balance: null,
      budget: null,
      modelsPicked: true,
      modelsCheckedAt: 1,
      status: { state: 'connected', checkedAt: 1, latencyMs: 10, error: null },
      models: [{ id: DEEPSEEK.model, name: 'DeepSeek V4', enabled: true, source: 'remote' }],
      createdAt: 1,
      updatedAt: 1,
    } as unknown as ModelProvider

    useAgentsStore.setState((s) => ({
      ...s,
      byId: {
        ...s.byId,
        [CODEX]: {
          ...s.byId[CODEX]!,
          account: { kind: 'account', label: 'ChatGPT', email: null },
        },
      },
    }))
    useAgentOptionsStore.setState({
      loaded: true,
      byId: {
        [CODEX]: {
          agentId: CODEX,
          config: [modelOption, baseEffort, contextOption],
          remembered: {},
          levels: { 'gpt-5.8-codex': baseEffort, 'gpt-5.9-codex': stagedEffort },
          speeds: { 'gpt-5.9-codex': stagedSpeed },
          noSpeeds: ['gpt-5.8-codex'],
          observedAt: 1,
        },
      },
    })
    useAgentProvidersStore.setState({
      byHost: {
        __local__: {
          providers: [provider],
          configs: {
            [CODEX]: { bindings: [{ providerId: DEEPSEEK.providerId, mainModel: DEEPSEEK.model }] },
          },
          loaded: true,
          loading: false,
        },
      },
    })
    setSession({ provider: DEEPSEEK, config: [modelOption, baseEffort] }, ['u1'])

    await open()
    const trigger = () => document.querySelector<HTMLButtonElement>('.ui-mdpc__trigger')!
    expect(trigger().textContent).toContain('DeepSeek V4')

    // Stage handoff to GPT-5.9 Codex.
    await act(async () => {
      trigger().click()
    })
    await act(async () => {
      ;[...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((el) => el.getAttribute('aria-label')?.startsWith('GPT-5.9 Codex'))!
        .click()
    })

    // Trigger reflects staged own model, own account source, effort, speed, and expanded context.
    expect(trigger().textContent).toContain('GPT-5.9 Codex')
    expect(trigger().textContent).not.toContain('GPT-5.8 Codex')
    expect(trigger().textContent).toContain('ChatGPT')
    expect(trigger().textContent).not.toContain('DeepSeek')
    expect(trigger().textContent).toContain('Extra high')
    expect(trigger().textContent).toContain('Fast')
    expect(trigger().textContent).toContain('1M')

    // Re-open picker: GPT-5.9 Codex is the marked row and exposes its effort levels.
    await act(async () => {
      trigger().click()
    })
    const selectedOption = document.querySelector<HTMLElement>(
      '[role="option"][aria-selected="true"]',
    )
    expect(selectedOption?.getAttribute('aria-label')).toContain('GPT-5.9 Codex')
    expect(document.body.textContent).toContain('Extra high')

    // Pick another own model (GPT-5.8 Codex): button & menu update and drop unsupported speed.
    await act(async () => {
      ;[...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((el) => el.getAttribute('aria-label')?.startsWith('GPT-5.8 Codex'))!
        .click()
    })
    expect(trigger().textContent).toContain('GPT-5.8 Codex')
    expect(trigger().textContent).not.toContain('GPT-5.9 Codex')
    expect(trigger().textContent).not.toContain('Fast')
    expect(trigger().textContent).toContain('Medium')

    // Undo restores the original provider on the button.
    const undo = [...document.querySelectorAll<HTMLButtonElement>('[role="status"] button')].find(
      (btn) => btn.textContent?.trim() === 'Undo',
    )
    expect(undo).toBeDefined()
    await act(async () => {
      undo!.click()
    })
    expect(trigger().textContent).toContain('DeepSeek V4')
    expect(trigger().textContent).not.toContain('GPT-5.8 Codex')

    // Re-stage GPT-5.9 Codex, adjust effort on the staged handoff, and send.
    calls = []
    requestOverride = (method) => {
      if (method === 'sessions.switchAgent') {
        setSession(
          {
            provider: null,
            config: [
              { ...modelOption, value: 'gpt-5.9-codex' },
              { ...stagedEffort, value: 'high' },
              stagedSpeed,
            ],
          },
          ['u1'],
        )
        return Promise.resolve()
      }
      return undefined
    }
    await act(async () => {
      trigger().click()
    })
    await act(async () => {
      ;[...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((el) => el.getAttribute('aria-label')?.startsWith('GPT-5.9 Codex'))!
        .click()
    })
    await act(async () => {
      trigger().click()
    })
    const highEffortBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-ef-idx]')].find(
      (btn) => btn.textContent?.trim() === 'High',
    )
    expect(highEffortBtn).toBeDefined()
    await act(async () => {
      highEffortBtn!.click()
    })
    expect(trigger().textContent).toContain('High')
    expect(calls.filter((c) => c.method === 'sessions.setConfigOption')).toHaveLength(0)

    await pressSend()
    await settle()
    expect(sent()).toEqual(['sessions.switchAgent'])
    expect(calls.at(-1)?.params).toMatchObject({
      provider: null,
      options: { model: 'gpt-5.9-codex', reasoning_effort: 'high' },
    })
    expect(trigger().textContent).toContain('GPT-5.9 Codex')
    expect(trigger().textContent).toContain('High')
  })
})

describe('remote agent handoff reconciliation (#11533)', () => {
  const ANTIGRAVITY = 'antigravity' as AgentId
  const CLAUDE = 'claude-code' as AgentId

  it('clears the staged switch strip once the session agent becomes the staged target', async () => {
    setSession({ agentId: ANTIGRAVITY, provider: null }, ['u1'])
    await open()
    act(() => {
      setPendingSwitch(SESSION, { agentId: CODEX, values: {}, summarize: true })
    })
    expect(document.querySelector('.kettu-switch')).not.toBeNull()

    // Another device completes the handoff to Codex and finishes a reply.
    act(() => {
      setSession({ agentId: CODEX, provider: null }, ['u1', 'a1'])
    })
    expect(useAgentSwitchStore.getState().pending[SESSION]).toBeUndefined()
    await waitFor(() => expect(document.querySelector('.kettu-switch')).toBeNull())

    await pressSend()
    expect(sent()).toEqual(['sessions.queue'])
  })

  it('keeps a distinct staged switch target when another device switches to a different agent', async () => {
    setSession({ agentId: ANTIGRAVITY, provider: null }, ['u1'])
    await open()
    act(() => {
      setPendingSwitch(SESSION, { agentId: CLAUDE, values: {}, summarize: true })
    })
    expect(document.querySelector('.kettu-switch')).not.toBeNull()

    // Mobile switches the session from Antigravity to Codex, while desktop staged Claude Code.
    act(() => {
      setSession({ agentId: CODEX, provider: null }, ['u1', 'a1'])
    })
    expect(useAgentSwitchStore.getState().pending[SESSION]?.agentId).toBe(CLAUDE)
    expect(document.querySelector('.kettu-switch')).not.toBeNull()
  })

  it('keeps a staged role transition until the session matches that role too', async () => {
    setSession({ agentId: ANTIGRAVITY, provider: null, role: null }, ['u1'])
    await open()
    act(() => {
      setPendingSwitch(SESSION, {
        agentId: CODEX,
        values: {},
        summarize: true,
        role: { ref: 'reviewer', title: 'Reviewer' },
      })
    })

    // Switching to Codex without the staged role keeps the role handoff staged.
    act(() => {
      setSession({ agentId: CODEX, provider: null, role: null }, ['u1', 'a1'])
    })
    expect(useAgentSwitchStore.getState().pending[SESSION]?.role?.ref).toBe('reviewer')
    expect(document.querySelector('.kettu-switch')).not.toBeNull()

    // Once the session also carries that role, the staged switch clears.
    act(() => {
      setSession(
        { agentId: CODEX, provider: null, role: { name: 'reviewer', title: 'Reviewer' } },
        ['u1', 'a1', 'a2'],
      )
    })
    expect(useAgentSwitchStore.getState().pending[SESSION]).toBeUndefined()
    await waitFor(() => expect(document.querySelector('.kettu-switch')).toBeNull())
  })

  it('does not show a stale switch strip when mounting after another device already switched', async () => {
    setPendingSwitch(SESSION, { agentId: CODEX, values: {}, summarize: true })
    setSession({ agentId: CODEX, provider: null }, ['u1', 'a1'])
    await open()
    expect(useAgentSwitchStore.getState().pending[SESSION]).toBeUndefined()
    await waitFor(() => expect(document.querySelector('.kettu-switch')).toBeNull())
  })
})
