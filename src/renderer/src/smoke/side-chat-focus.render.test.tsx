import { act, cleanup, render, renderHook } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentId } from '@shared/thread'
import { useKeyboardShortcuts } from '@renderer/app/shortcuts'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Composer } from '@renderer/features/session/composer/composer'
import SideChatPane from '@renderer/features/side-chat/side-chat-rail'
import { useSettingsStore } from '@renderer/stores/settings'
import { openSideChat } from '@renderer/stores/side-chat'
import { useThreadsStore } from '@renderer/stores/threads'
import { openSession, useViewStore } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

const AGENT = 'codex' as AgentId

// See input-history.render.test.tsx for both.
document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())
MotionGlobalConfig.skipAnimations = true

function thread(id: string) {
  return {
    status: 'ready',
    older: null,
    loadingOlder: false,
    olderFailure: null,
    gap: null,
    state: {
      order: [],
      byId: {},
      session: {
        id,
        agentId: AGENT,
        projectPath: '/Users/me/code/app',
        status: 'ready',
        origin: 'user',
        parentId: null,
        title: id,
        commands: [],
        config: [],
        queue: [],
        sideChat: { route: 'codex', answerAgent: null, entries: [] },
      },
    },
  }
}

beforeEach(() => {
  seedStores()
  Object.assign(window.kettu, { agents: { request: () => new Promise(() => {}) } })
  useThreadsStore.setState({
    replicas: { pinned: thread('pinned'), finished: thread('finished') } as never,
  })
})

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, shortcuts: { ...s.settings.shortcuts, overrides: {} } },
  }))
})

/** A session with its side chat, whose column may stay on the session before for a moment. */
function page(id: string, side = id) {
  return (
    <TooltipProvider>
      <aside className="ui-as-side">
        <button type="button">row</button>
      </aside>
      <Composer key={id} sessionId={id} agentName="Codex" trayAgentId={AGENT} trayHostId={null} />
      <SideChatPane key={`side-${side}`} sessionId={side} />
    </TooltipProvider>
  )
}

const sideInput = () => document.querySelector<HTMLElement>('[data-side-chat-input]')
const inComposer = () => document.activeElement?.closest('.cm-content') != null

it('gives a side chat the focus once, and the composer each time a session is switched to', async () => {
  const { rerender } = render(page('pinned'))
  await settle()
  expect(inComposer()).toBe(true)
  act(() => openSideChat('pinned'))
  expect(document.activeElement).toBe(sideInput())

  rerender(page('finished', 'pinned'))
  await settle()
  expect(inComposer()).toBe(true)
  rerender(page('finished'))
  await settle()
  rerender(page('pinned'))
  await settle()
  expect(inComposer()).toBe(true)

  act(() => openSideChat('pinned', 'a passage'))
  expect(document.activeElement).toBe(sideInput())
})

it('takes the focus from the row a session was opened with, and not again later', async () => {
  const { rerender } = render(page('pinned'))
  await settle()
  const row = document.querySelector<HTMLElement>('.ui-as-side button')!
  act(() => row.focus())
  rerender(page('finished'))
  await settle()
  expect(inComposer()).toBe(true)

  act(() => row.focus())
  for (const status of ['running', 'ready'] as const) {
    act(() =>
      useThreadsStore.setState((s) => {
        const replica = s.replicas['finished']!
        const state = replica.state!
        return {
          replicas: {
            ...s.replicas,
            finished: { ...replica, state: { ...state, session: { ...state.session, status } } },
          },
        }
      }),
    )
    await settle()
  }
  expect(document.activeElement).toBe(row)
})

it("lets the user's own shortcuts through in the side chat's input, not in another", () => {
  useSettingsStore.setState((s) => ({
    settings: {
      ...s.settings,
      shortcuts: { ...s.settings.shortcuts, overrides: { nextSession: 'Mod+Shift+U' } },
    },
  }))
  act(() => openSession('pinned', '/Users/dev/app'))
  renderHook(() => useKeyboardShortcuts())
  const press = (mark: boolean): boolean => {
    const input = document.createElement('textarea')
    if (mark) input.dataset['sideChatInput'] = 'pinned'
    document.body.append(input)
    input.focus()
    const mac = window.kettu.platform === 'darwin'
    const event = new KeyboardEvent('keydown', {
      key: 'U',
      code: 'KeyU',
      shiftKey: true,
      ctrlKey: !mac,
      metaKey: mac,
      bubbles: true,
      cancelable: true,
    })
    act(() => void input.dispatchEvent(event))
    return event.defaultPrevented
  }
  const shown = vi.fn()
  const stop = useViewStore.subscribe(shown)
  expect(press(false)).toBe(false)
  expect(shown).not.toHaveBeenCalled()
  expect(press(true)).toBe(true)
  expect(shown).toHaveBeenCalled()
  stop()
})
