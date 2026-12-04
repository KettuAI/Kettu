// Verifies BotHandoffEntry rendering and button actions across legacy, dispatched,
// completed, and failed states; the result goes back to the session without a button.

import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import enBots from '@shared/locales/en/bots.json'
import type { BotHandoffEntry as Entry } from '@shared/thread'

const state = vi.hoisted(() => ({
  entry: null as Entry | null,
  buttons: [] as Array<{ label: string; onClick?: () => void }>,
  hostRpc: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  openBot: vi.fn<(botId: string) => void>(),
  openSession: vi.fn<(sessionId: string, projectPath: string) => void>(),
}))

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return ''
}

vi.mock(
  '@hugeicons/core-free-icons',
  () =>
    new Proxy(
      {},
      {
        get: (_target, prop) => (prop === '__esModule' ? true : prop === 'then' ? undefined : prop),
        has: (_target, prop) => prop !== 'then',
      },
    ),
)

vi.mock('@renderer/components/ui/button', () => ({
  Button: (props: { children?: ReactNode; onClick?: () => void; disabled?: boolean }) => {
    state.buttons.push({ label: textOf(props.children).trim(), onClick: props.onClick })
    return createElement('button', { type: 'button', disabled: props.disabled }, props.children)
  },
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => null,
}))

vi.mock('@renderer/features/bots/bot-avatar', () => ({
  BotAvatar: () => createElement('span', { 'data-testid': 'bot-avatar' }),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => state.hostRpc(...args),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/stores/bots', () => ({
  useBotsStore: (selector: (store: { byId: Record<string, unknown> }) => unknown) =>
    selector({ byId: {} }),
}))

vi.mock('@renderer/stores/view', () => ({
  openBot: (botId: string) => state.openBot(botId),
  openSession: (sessionId: string, projectPath: string) =>
    state.openSession(sessionId, projectPath),
}))

vi.mock('../use-thread', () => ({
  useEntry: () => state.entry,
  useEntryAnimation: () => '',
}))

import { BotHandoffEntry } from './bot-handoff-entry'

const i18n = i18next.createInstance()

function makeEntry(overrides: Partial<Entry> = {}): Entry {
  return {
    kind: 'bot_handoff',
    id: 'handoff-1',
    botId: 'bot-aabbcc112233',
    botName: 'Ops Bot',
    botHandle: 'ops',
    botSessionId: 'main-1',
    prompt: 'Fix flaky auth tests',
    status: 'sent',
    summary: null,
    after: null,
    ...overrides,
  }
}

function renderCard(entry: Entry): string {
  state.entry = entry
  state.buttons = []
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(BotHandoffEntry, { sessionId: 'user-sess-1', entryId: entry.id }),
    ),
  )
}

describe('BotHandoffEntry (#3214)', () => {
  beforeAll(async () => {
    await i18n.use(initReactI18next).init({
      lng: 'en',
      resources: { en: { bots: enBots } },
      interpolation: { escapeValue: false },
    })
  })

  beforeEach(() => {
    state.entry = null
    state.buttons = []
    state.hostRpc.mockReset()
    state.hostRpc.mockResolvedValue(undefined)
    state.openBot.mockReset()
    state.openSession.mockReset()
  })

  it('renders legacy sent entries without dispatches cleanly and hides summary forwarding', () => {
    const html = renderCard(makeEntry({ status: 'sent', summary: null }))
    expect(html).toContain('Handed off to Ops Bot (@ops)')
    expect(html).toContain('Fix flaky auth tests')
    expect(html).not.toContain('Send summary to current Agent')
  })

  it('shows dispatched work progress without premature completion or forwarding while status is sent', () => {
    const html = renderCard(
      makeEntry({
        status: 'sent',
        // Even if stale/interim summary were present on a sent row, it must not render as final.
        summary: 'Dispatched work session...',
        dispatches: [
          {
            requestId: 'req-1',
            title: 'Fix auth lock race',
            status: 'running',
            sessionId: 'work-1',
            targetHostId: null,
            projectPath: '/Users/dev/app',
            projectName: 'app',
          },
        ],
      }),
    )
    expect(html).toContain('Ops Bot dispatched a work session')
    expect(html).toContain('Fix auth lock race')
    expect(html).toContain('Working')
    expect(html).toContain('Open session')
    expect(html).not.toContain('Dispatched work session...')
    expect(html).not.toContain('Send summary to current Agent')

    const openWorkBtn = state.buttons.find((b) => b.label === 'Open session')
    expect(openWorkBtn).toBeDefined()
    openWorkBtn?.onClick?.()
    expect(state.openSession).toHaveBeenCalledWith('work-1', '/Users/dev/app')
  })

  it('shows plural header when multiple work sessions are dispatched', () => {
    const html = renderCard(
      makeEntry({
        status: 'sent',
        dispatches: [
          {
            requestId: 'req-1',
            title: 'Update API',
            status: 'delivered',
            sessionId: 'work-1',
            targetHostId: null,
            projectPath: '/Users/dev/app',
            projectName: 'app',
          },
          {
            requestId: 'req-2',
            title: 'Update docs',
            status: 'queued',
            sessionId: null,
            targetHostId: null,
            projectPath: '/Users/dev/app',
            projectName: 'app',
          },
        ],
      }),
    )
    expect(html).toContain('Ops Bot dispatched 2 work sessions')
    expect(html).toContain('Update API')
    expect(html).toContain('Update docs')
    expect(html).toContain('Done')
    expect(html).toContain('Queued')
  })

  it('shows the final conclusion with no button to forward it, since it goes back on its own', () => {
    const html = renderCard(
      makeEntry({
        status: 'completed',
        summary: 'Final fix verified: all 42 auth tests pass.',
        dispatches: [
          {
            requestId: 'req-1',
            title: 'Fix auth lock race',
            status: 'delivered',
            sessionId: 'work-1',
            targetHostId: null,
            projectPath: '/Users/dev/app',
            projectName: 'app',
          },
        ],
      }),
    )
    expect(html).toContain('Ops Bot replied')
    expect(html).toContain('Final fix verified: all 42 auth tests pass.')
    expect(html).toContain('Open session')
    expect(html).not.toContain('Send summary to current Agent')
    expect(state.buttons.map((b) => b.label)).toEqual(['Open Bot', 'Open session'])
    for (const button of state.buttons) button.onClick?.()
    expect(state.hostRpc).not.toHaveBeenCalled()
    expect(state.openBot).toHaveBeenCalledWith('bot-aabbcc112233')
    expect(state.openSession).toHaveBeenCalledWith('work-1', '/Users/dev/app')
  })

  it('shows clear failure reason without a misleading Send summary button when failed', () => {
    const html = renderCard(
      makeEntry({
        status: 'failed',
        summary: 'Task "Fix auth lock race" was cancelled.',
        dispatches: [
          {
            requestId: 'req-1',
            title: 'Fix auth lock race',
            status: 'cancelled',
            sessionId: 'work-1',
            targetHostId: null,
            projectPath: '/Users/dev/app',
            projectName: 'app',
          },
        ],
      }),
    )
    expect(html).toContain('Ops Bot could not complete the handoff')
    expect(html).toContain('Task &quot;Fix auth lock race&quot; was cancelled.')
    expect(html).not.toContain('Send summary to current Agent')
  })

  it('renders a compact single-line event row when handed off from a Bot main chat (#3905)', () => {
    const html = renderCard(
      makeEntry({
        botName: 'Docs',
        botHandle: 'docs',
        prompt: 'Update the relay pairing docs after the port change',
        fromBot: true,
      }),
    )
    expect(html).toContain('data-bot-handoff-inline')
    expect(html).toContain('Handed to')
    expect(html).toContain('Docs')
    expect(html).toContain('Update the relay pairing docs after the port change')
    expect(html).not.toContain('Open Bot')
  })
})
