import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentOptions } from '@shared/agent-host'
import type { AgentId, ConfigOption } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Composer } from '@renderer/features/session/composer/composer'
import { clearDraft } from '@renderer/features/session/composer/drafts'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { useAgentsStore } from '@renderer/stores/agents'
import { useFilesStore, type ProjectFiles } from '@renderer/stores/files'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { seedStores, settle } from './fixtures'

const CODEX = 'codex' as AgentId
const CLAUDE = 'claude-code' as AgentId
const WORK = 'claude-code~work' as AgentId
const PROJECT = '/Users/me/code/app'
const SESSION = 'mention-keys'

// As in the input history's test: a browser tells of a selection change after the editor's update.
document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())
MotionGlobalConfig.skipAnimations = true

const options = (agentId: AgentId, ...models: string[]): AgentOptions => ({
  agentId,
  config:
    models.length === 0
      ? []
      : [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: models[0]!,
            choices: models.map((id) => ({ value: id, name: id })),
          } as ConfigOption,
        ],
  remembered: {},
  levels: {},
  pinned: [],
  observedAt: 1,
})

const view = (): EditorView =>
  EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!
const text = (): string => view().state.doc.toString()
const focused = (): HTMLElement => document.activeElement as HTMLElement
/** The agent of the rail that has the focus, if one has. */
const onAgent = (): string | null => focused().getAttribute('data-slot-id')
/** The model the focused list is on, which must be the one a screen reader is told of. */
const onModel = (): string | null => {
  expect(focused().getAttribute('role')).toBe('listbox')
  expect(focused().hasAttribute('data-pointing')).toBe(true)
  const row = focused().querySelector('[data-active]')
  expect(focused().getAttribute('aria-activedescendant')).toBe(row?.id)
  return row?.querySelector('.ui-mdpc__title-name')?.textContent ?? null
}
const inEditor = (): boolean => view().contentDOM.contains(focused())
const menuOpen = (): boolean =>
  view().contentDOM.closest('[aria-expanded="true"]') !== null ||
  document.querySelector('[role="textbox"][aria-expanded="true"]') !== null

/** Presses a key where the focus is; false when the menu took it. */
async function press(key: string, init: object = {}): Promise<boolean> {
  const left = fireEvent.keyDown(focused(), { key, ...init })
  await settle()
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
  })
  await settle()
  return left
}

async function open(typed: string): Promise<void> {
  render(
    <TooltipProvider>
      <Composer sessionId={SESSION} agentName="Codex" trayAgentId={CODEX} trayHostId={null} />
    </TooltipProvider>,
  )
  await settle()
  act(() => view().focus())
  act(() =>
    view().dispatch({
      changes: { from: 0, insert: typed },
      selection: { anchor: typed.length },
      userEvent: 'input.type',
    }),
  )
  await settle()
  expect(menuOpen()).toBe(true)
}

beforeEach(() => {
  applyLanguage('en')
  const api = window.kettu as unknown as Record<string, unknown>
  const noop = () => () => {}
  const served = new Proxy({} as Record<PropertyKey, unknown>, {
    get: (_target, name) => (name === 'request' ? () => new Promise(() => {}) : noop),
  })
  api.agents = served
  api.hosts = served
  seedStores()
  useSessionsStore.setState({ byId: {} })
  useAgentOptionsStore.setState({
    loaded: true,
    byId: {
      [CODEX]: options(CODEX, 'gpt-one', 'gpt-two', 'gpt-three'),
      [CLAUDE]: options(CLAUDE, 'sonnet-a', 'sonnet-b'),
      [WORK]: options(WORK),
    },
  })
  useAgentProvidersStore.setState({
    byHost: { __local__: { providers: [], configs: {}, loaded: true, loading: false } },
  })
  useThreadsStore.setState({
    replicas: {
      [SESSION]: {
        status: 'ready',
        older: null,
        loadingOlder: false,
        olderFailure: null,
        gap: null,
        state: {
          order: [],
          byId: {},
          session: {
            id: SESSION,
            agentId: CODEX,
            projectPath: PROJECT,
            status: 'ready',
            origin: 'user',
            parentId: null,
            title: SESSION,
            commands: [],
            config: [],
            queue: [],
          },
        },
      },
    } as never,
  })
  const paths = ['src/topic.ts']
  useFilesStore.setState({
    byProject: {
      [PROJECT]: {
        paths,
        folders: [],
        ignored: [],
        ignoredFolders: [],
        partialFolders: [],
        externalSymlinks: [],
        known: new Set(paths),
        knownFolders: new Set(['src']),
        truncated: false,
        error: null,
      } satisfies ProjectFiles,
    },
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  clearDraft(SESSION)
})

describe('choosing an agent and a model in the @ menu with the keys (#9937)', () => {
  it('goes through the agents, into the models and back', async () => {
    await open('@')
    await press('ArrowRight')
    expect(onAgent()).toBe(CODEX)
    await press('ArrowDown')
    expect(onAgent()).toBe(CLAUDE)
    expect(focused().getAttribute('aria-selected')).toBe('true')
    await press('ArrowRight')
    expect(onModel()).toBe('sonnet-a')
    await press('ArrowDown')
    expect(onModel()).toBe('sonnet-b')
    await press('ArrowLeft')
    expect(onAgent()).toBe(CLAUDE)
    await press('ArrowUp')
    expect(onAgent()).toBe(CODEX)
    await press('ArrowLeft')
    expect(inEditor()).toBe(true)
    expect(menuOpen()).toBe(true)
  })

  it('inserts the model Enter is on', async () => {
    await open('@')
    await press('Enter')
    await press('ArrowRight')
    await press('ArrowDown')
    expect(onModel()).toBe('gpt-two')
    await press('Enter')
    expect(inEditor()).toBe(true)
    expect(view().contentDOM.textContent).toContain('gpt-two')
  })

  it('inserts the agent Enter is on', async () => {
    await open('@')
    await press('ArrowRight')
    await press('ArrowDown')
    await press('Enter')
    expect(inEditor()).toBe(true)
    expect(view().contentDOM.textContent).toContain('sonnet-a')
  })

  it('starts on the model that was typed', async () => {
    await open('@sonnet-b')
    await press('ArrowRight')
    expect(onModel()).toBe('sonnet-b')
    await press('ArrowLeft')
    expect(onAgent()).toBe(CLAUDE)
  })

  it('keeps the focus while the agents are read again', async () => {
    await open('@')
    await press('ArrowRight')
    const { byId, order } = useAgentsStore.getState()
    await act(async () => useAgentsStore.setState({ order: [...order].reverse() }))
    expect(onAgent()).toBe(CODEX)
    const rest = Object.fromEntries(Object.entries(byId).filter(([id]) => id !== CODEX))
    await act(async () =>
      useAgentsStore.setState({ byId: rest, order: order.filter((id) => id !== CODEX) }),
    )
    await settle()
    expect(onAgent()).toBe(CLAUDE)
    await press('ArrowDown')
    expect(onAgent()).toBe(WORK)
  })

  it('closes with Escape, and the menu with it', async () => {
    await open('@')
    await press('ArrowRight')
    await press('Escape')
    expect(inEditor()).toBe(true)
    expect(menuOpen()).toBe(false)
    expect(text()).toBe('@')
  })

  it('leaves the keys to an input method that is composing', async () => {
    await open('@')
    for (const key of ['ArrowRight', 'ArrowDown', 'Enter']) {
      await press(key, { keyCode: 229, isComposing: true })
      expect(inEditor()).toBe(true)
      expect(text()).toBe('@')
      expect(menuOpen()).toBe(true)
    }
  })

  it('leaves the right key alone where there are no models', async () => {
    await open('@')
    await press('ArrowRight')
    await press('ArrowUp')
    expect(onAgent()).toBe(WORK)
    expect(await press('ArrowRight')).toBe(true)
    expect(onAgent()).toBe(WORK)
  })

  it('leaves the left and right keys alone on a file', async () => {
    await open('@topic')
    expect(document.querySelector('[role="option"][data-highlighted]')?.textContent).toContain(
      'topic.ts',
    )
    await press('ArrowRight')
    await press('ArrowLeft')
    expect(inEditor()).toBe(true)
    expect(text()).toBe('@topic')
  })
})
