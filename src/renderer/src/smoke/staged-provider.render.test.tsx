import { act, cleanup, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
  applyLanguage('en')
  calls = []
  const api = window.kettu as unknown as Record<string, unknown>
  api.agents = new Proxy({} as Record<PropertyKey, unknown>, {
    get: (_target, key) =>
      key === 'request'
        ? (method: string, params: unknown) => {
            calls.push({ method, params })
            return new Promise(() => {})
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
