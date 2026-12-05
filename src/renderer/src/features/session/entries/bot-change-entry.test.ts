// Verifies the create_bot confirmation card (#3905): proposing Bot header, wider-grant pill,
// Entries: None yet, full role, Edit first prefill, Create/Decline, and settled outcome line.

import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS } from '@shared/bots'
import enBots from '@shared/locales/en/bots.json'
import enSession from '@shared/locales/en/session.json'
import type { BotChangeEntry as Entry } from '@shared/thread'

const state = vi.hoisted(() => ({
  entry: null as Entry | null,
  hostRpc: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  openBot: vi.fn<(botId: string) => void>(),
  openBotEditor: vi.fn<(example: unknown, options: unknown) => void>(),
  capturedActions: null as ReactNode,
  capturedOnDecision: null as ((next: { allow: boolean } | null) => void) | null,
}))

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

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => null,
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: ({ agent }: { agent: string }) =>
    createElement('span', { 'data-testid': `agent-mark-${agent}` }),
}))

vi.mock('@renderer/features/bots/bot-avatar', () => ({
  BotAvatar: ({ name, size }: { name: string; size?: number }) =>
    createElement('span', { 'data-testid': `bot-avatar-${name}-${size}` }),
}))

vi.mock('@renderer/components/affect/permission-request', () => ({
  PermissionRequest: (props: {
    agent: { name: string; avatar?: ReactNode }
    target?: string
    actions?: ReactNode
    children?: ReactNode
    onDecisionChange?: (next: { allow: boolean } | null) => void
    labels?: {
      title?: (name: string, action: string) => ReactNode
      risk?: (risk: string) => string
      allow?: (scope: string, minutes: number) => ReactNode
      deny?: ReactNode
    }
  }) => {
    state.capturedActions = props.actions ?? null
    state.capturedOnDecision = props.onDecisionChange ?? null
    return createElement(
      'div',
      { 'data-testid': 'permission-request' },
      createElement(
        'header',
        null,
        props.agent.avatar,
        createElement(
          'span',
          { 'data-testid': 'title' },
          props.labels?.title?.(props.agent.name, ''),
        ),
        createElement('span', { 'data-testid': 'target' }, props.target),
        createElement('span', { 'data-testid': 'risk' }, props.labels?.risk?.('risky')),
      ),
      props.children,
      createElement(
        'footer',
        null,
        props.actions,
        createElement('button', { type: 'button', 'data-testid': 'deny' }, props.labels?.deny),
        createElement(
          'button',
          { type: 'button', 'data-testid': 'allow' },
          props.labels?.allow?.('once', 60),
        ),
      ),
    )
  },
}))

vi.mock('@renderer/app/events', () => ({
  emitAppEvent: vi.fn(),
}))

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => state.hostRpc(...args),
}))

vi.mock('@renderer/stores/agents', () => ({
  agentName: (id: string) => (id === 'claude-code' ? 'Claude Code' : id),
}))

vi.mock('@renderer/stores/bots', () => ({
  useBotsStore: (selector: (s: { byId: Record<string, unknown> }) => unknown) =>
    selector({
      byId: {
        'bot-dev': {
          id: 'bot-dev',
          name: 'Dev',
          avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        },
      },
    }),
}))

vi.mock('@renderer/stores/hosts', () => ({
  useHostsStore: (selector: (s: { status: { self: { name: string } } }) => unknown) =>
    selector({ status: { self: { name: 'friendMac' } } }),
}))

vi.mock('@renderer/stores/view', () => ({
  openBot: (botId: string) => state.openBot(botId),
  openBotEditor: (example: unknown, options: unknown) => state.openBotEditor(example, options),
}))

vi.mock('./helpers', () => ({
  revealWaiting: vi.fn(),
}))

vi.mock('./session-host', () => ({
  useSessionHost: () => ({ hostId: null, name: null }),
}))

vi.mock('./use-answering', () => ({
  useAnswering: () => ({
    answering: null,
    error: null,
    away: false,
    send: async (_key: string, fn: () => Promise<void>) => {
      await fn()
      return true
    },
  }),
}))

vi.mock('../use-thread', () => ({
  useEntry: () => state.entry,
  useEntryAnimation: () => '',
}))

import { BotChangeEntry } from './bot-change-entry'

const i18n = i18next.createInstance()

function makeCreateEntry(overrides: Partial<Entry> = {}): Entry {
  return {
    kind: 'bot_change',
    id: 'change-1',
    action: 'create',
    botId: null,
    bot: {
      name: 'Docs',
      handle: 'docs',
      description: 'Keeps user-facing docs in sync.',
      avatar: { kind: 'preset', preset: 'owl', palette: 'sage' },
      agentId: 'claude-code',
      model: 'Opus 4.7',
      effort: 'high',
      grants: [
        {
          kind: 'project',
          hostId: null,
          path: '/Users/dev/KettuAI',
          name: 'KettuAI',
          level: 'write',
        },
        {
          kind: 'project',
          hostId: null,
          path: '/Users/dev/website',
          name: 'website',
          level: 'write',
        },
      ],
      targets: [],
      scope: { level: 'edit', web: true },
      limits: { ...DEFAULT_BOT_LIMITS },
      roleMarkdown: 'Keep user-facing docs in sync with the code.\nNever push directly.',
    },
    before: null,
    sessions: null,
    proposer: {
      botId: 'bot-dev',
      botName: 'Dev',
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
      widerGrantIndices: [1],
      createdBy: {
        kind: 'bot',
        at: Date.UTC(2026, 11, 3, 12, 0, 0),
        botId: 'bot-dev',
        botName: 'Dev',
        request: 'Make a Docs Bot for us',
      },
    },
    outcome: null,
    expiresAt: Date.UTC(2026, 11, 3, 12, 10, 0),
    after: null,
    ...overrides,
  }
}

function renderEntry(entry: Entry): string {
  state.entry = entry
  state.capturedActions = null
  state.capturedOnDecision = null
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(BotChangeEntry, {
        sessionId: 'main-dev',
        entryId: entry.id,
        agentName: 'Claude Code',
      }),
    ),
  )
}

describe('BotChangeEntry create proposal card (#3905)', () => {
  beforeAll(async () => {
    await i18n.use(initReactI18next).init({
      lng: 'en',
      resources: { en: { bots: enBots, session: enSession } },
      interpolation: { escapeValue: false },
    })
  })

  beforeEach(() => {
    state.entry = null
    state.hostRpc.mockReset()
    state.hostRpc.mockResolvedValue(undefined)
    state.openBot.mockReset()
    state.openBotEditor.mockReset()
  })

  it('shows proposer header, wider-grant pill, Entries: None yet, full role, and Edit first action', () => {
    const html = renderEntry(makeCreateEntry())
    expect(html).toContain('<b>Dev</b> wants to <b>create a Bot</b>')
    expect(html).toContain('data-testid="target">Docs<')
    expect(html).toContain('Needs approval')
    expect(html).toContain('@docs · lives on friendMac')
    expect(html).toContain('Claude Code · Opus 4.7 · High')
    expect(html).toContain('KettuAI · Read-write files')
    expect(html).toContain('Dev doesn’t have this')
    expect(html).toContain('website · Read-write files')
    expect(html).toContain('Entries')
    expect(html).toContain('None yet')
    expect(html).toContain('Keep user-facing docs in sync with the code.')
    expect(html).toContain('Never push directly.')
    expect(html).toContain('Edit first')
    expect(html).toContain('Decline')
    expect(html).toContain('Create')

    const editButton = state.capturedActions as { props?: { onClick?: () => void } } | null
    expect(editButton?.props?.onClick).toBeTypeOf('function')
    editButton?.props?.onClick?.()
    expect(state.openBotEditor).toHaveBeenCalledWith(null, {
      hostId: null,
      prefill: expect.objectContaining({
        name: 'Docs',
        handle: 'docs',
        roleMarkdown: 'Keep user-facing docs in sync with the code.\nNever push directly.',
        proposal: { sessionId: 'main-dev', entryId: 'change-1', hostId: null },
        createdBy: expect.objectContaining({ kind: 'bot', botId: 'bot-dev' }),
      }),
    })
  })

  it('renders the settled done line with the created Bot name and Open Bot link', () => {
    const html = renderEntry(
      makeCreateEntry({
        outcome: { kind: 'done', botId: 'bot-docs-1', botName: 'Docs Edited' },
      }),
    )
    expect(html).toContain('Created Docs Edited')
    expect(html).toContain('Open Bot')
  })

  it('renders delete proposal without a keep-sessions checkbox and sends keepSessions=true on confirm', () => {
    const html = renderEntry(
      makeCreateEntry({
        id: 'change-del-1',
        action: 'delete',
        botId: 'bot-docs-1',
        proposer: undefined,
        sessions: 2,
      }),
    )
    expect(html).not.toContain('type="checkbox"')
    expect(html).toContain(
      'Its chats, memory, workspace and entries are deleted; the work sessions it opened in projects stay, as ordinary sessions.',
    )
    state.capturedOnDecision?.({ allow: true })
    expect(state.hostRpc).toHaveBeenCalledWith('bots.answerChange', {
      sessionId: 'main-dev',
      entryId: 'change-del-1',
      decision: 'confirm',
      keepSessions: true,
    })
  })
})
