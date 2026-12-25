import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotView } from '@shared/bots'
import type { AgentId, SessionView as ThreadSessionView, ThreadEntry } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import BotWorkbench from '@renderer/features/bots/bot-workbench'
import { SessionView } from '@renderer/features/session/session-view'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { mountGuard, seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

// happy-dom has no custom highlights, which ReplyToSelection uses while a quote box is open.
const css = Object.assign(Object.create(CSS), { highlights: new Map() })
Object.defineProperty(globalThis, 'CSS', { value: css, configurable: true })
Object.assign(globalThis, { Highlight: class {} })

const PROJECT_PATH = '/Users/me/code/app'
const AGENT_ID = 'claude-code' as AgentId
const NOW = 1_770_000_000_000

let guard: ReturnType<typeof mountGuard>

function makeReplyEntries(text: string): ThreadEntry[] {
  return [
    {
      kind: 'user',
      id: 'u1',
      at: NOW - 10_000,
      content: [{ type: 'text', text: 'Summarize the change.' }],
    },
    {
      kind: 'agent',
      id: 'a1',
      at: NOW - 5_000,
      markdown: text,
      streaming: false,
      attachments: [],
    },
    {
      kind: 'turn_end',
      id: 'e1',
      stopReason: 'end_turn',
      durationMs: 1_500,
    },
  ]
}

function seedSession(
  id: string,
  origin: ThreadSessionView['origin'],
  replyText: string,
  options: {
    summary?: Partial<SessionSummary>
    session?: Partial<ThreadSessionView>
  } = {},
): void {
  const base = useSessionsStore.getState().byId['running']!
  const summary: SessionSummary = {
    ...base,
    id,
    agentId: AGENT_ID,
    projectPath: PROJECT_PATH,
    scratch: false,
    title: `Session ${id}`,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    parentId: origin === 'subagent' ? 'running' : null,
    origin,
    archivedAt: null,
    ...options.summary,
  }
  useSessionsStore.setState((s) => ({
    byId: { ...s.byId, [id]: summary },
  }))

  const entries = makeReplyEntries(replyText)
  const threadSession: ThreadSessionView = {
    id,
    acpSessionId: null,
    agentId: AGENT_ID,
    projectPath: PROJECT_PATH,
    status: 'ready',
    origin,
    parentId: origin === 'subagent' ? 'running' : null,
    title: summary.title,
    commands: [],
    config: [],
    usage: null,
    error: null,
    queue: [],
    queuePaused: false,
    turnStartedAt: null,
    turnStartUsed: null,
    createdAt: NOW - 10_000,
    updatedAt: NOW - 5_000,
    subagent:
      origin === 'subagent'
        ? { description: 'Reads the tests', canCancel: false, stateKnown: true, stopReason: null }
        : null,
    routine: null,
    ...options.session,
  }
  const byId = Object.fromEntries(entries.map((entry) => [entry.id, entry]))
  useThreadsStore.setState((s) => ({
    replicas: {
      ...s.replicas,
      [id]: {
        status: 'ready',
        error: null,
        older: null,
        loadingOlder: false,
        olderFailure: null,
        gap: null,
        plan: null,
        state: {
          order: entries.map((entry) => entry.id),
          byId,
          session: threadSession,
        },
      } as never,
    },
  }))
}

function seedBot(id: string, sessionId: string, overrides: Partial<BotView> = {}): void {
  const base = useBotsStore.getState().byId['release-bot']!
  const bot: BotView = {
    ...base,
    id,
    name: overrides.name ?? 'Built-in Bot',
    handle: overrides.handle ?? id,
    mainSessionId: sessionId,
    chats: [
      {
        id: 'default',
        kind: 'main',
        sessionId,
        title: 'Main chat',
        archived: false,
        createdAt: NOW - 10_000,
        updatedAt: NOW - 5_000,
      },
    ],
    ...overrides,
  }
  useBotsStore.setState((s) => ({
    byId: { ...s.byId, [id]: bot },
  }))
}

async function selectAgentReply(container: HTMLElement): Promise<void> {
  const message = await waitFor(() => {
    const node = container.querySelector<HTMLElement>('[data-agent-message]')
    expect(node).not.toBeNull()
    return node!
  })
  const viewport =
    message.closest<HTMLElement>('[data-slot="message-scroller-viewport"]') ??
    message.parentElement!
  vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 600))
  const rect = new DOMRect(40, 120, 160, 20)
  const range = document.createRange()
  range.selectNodeContents(message)
  vi.spyOn(range, 'getBoundingClientRect').mockReturnValue(rect)
  vi.spyOn(range, 'getClientRects').mockReturnValue([rect] as unknown as DOMRectList)
  const selection = document.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  fireEvent.pointerUp(document)
  await settle()
}

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  document.getSelection()?.removeAllRanges()
  cleanup()
  useThreadsStore.setState({ replicas: {} })
  document.body.replaceChildren()
  guard.restore()
  vi.restoreAllMocks()
})

describe('reply selection actions across session types (#11490)', () => {
  it('shows Quote and Reply when selecting an assistant reply in a built-in Bot main chat', async () => {
    const botId = 'builtin-quote-bot'
    const sessionId = 'builtin-quote-session'
    seedSession(sessionId, 'bot_main', 'Built-in Bot reply text.', {
      summary: {
        bot: { botId, botName: 'Built-in Bot', role: 'main', visibility: 'bot_private' },
      },
      session: {
        bot: { botId, botName: 'Built-in Bot', role: 'main', visibility: 'bot_private' },
      },
    })
    seedBot(botId, sessionId, { name: 'Built-in Bot' })

    const { container } = render(
      <TooltipProvider>
        <BotWorkbench botId={botId} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('built-in Bot workbench')

    await selectAgentReply(container)
    expect(await screen.findByRole('button', { name: 'Quote' })).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Reply' })).toBeTruthy()
  })

  it('hides Quote and Reply in an external Bot chat that uses a custom composer', async () => {
    const botId = 'external-muse-bot'
    const sessionId = 'external-muse-session'
    seedSession(sessionId, 'bot_main', 'External Bot reply text.', {
      summary: {
        bot: { botId, botName: 'Muse Bot', role: 'main', visibility: 'bot_private' },
      },
      session: {
        bot: { botId, botName: 'Muse Bot', role: 'main', visibility: 'bot_private' },
      },
    })
    seedBot(botId, sessionId, {
      name: 'Muse Bot',
      external: { provider: 'muse' },
      externalState: {
        state: 'ready',
        detail: null,
        accountName: 'Demo User',
        syncedAt: NOW,
      },
    })

    const { container } = render(
      <TooltipProvider>
        <BotWorkbench botId={botId} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('external Bot workbench')
    expect(container.textContent).toContain('Muse account')

    await selectAgentReply(container)
    expect(screen.queryByRole('button', { name: 'Quote' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull()
  })

  it('keeps the unreachable banner and hides Quote and Reply for an unreachable external Bot', async () => {
    const botId = 'external-unreachable-bot'
    const sessionId = 'external-unreachable-session'
    seedSession(sessionId, 'bot_main', 'External Bot cached reply text.', {
      summary: {
        bot: { botId, botName: 'Muse Bot', role: 'main', visibility: 'bot_private' },
      },
      session: {
        bot: { botId, botName: 'Muse Bot', role: 'main', visibility: 'bot_private' },
      },
    })
    seedBot(botId, sessionId, {
      name: 'Muse Bot',
      external: { provider: 'muse' },
      externalState: {
        state: 'unreachable',
        detail: 'Network error',
        accountName: 'Demo User',
        syncedAt: NOW,
      },
    })

    const { container } = render(
      <TooltipProvider>
        <BotWorkbench botId={botId} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('unreachable external Bot workbench')
    expect(container.textContent).toContain('Muse does not answer')
    expect(screen.getByPlaceholderText('You can send messages once it is connected')).toBeTruthy()

    await selectAgentReply(container)
    expect(screen.queryByRole('button', { name: 'Quote' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull()
  })

  it('shows Quote and Reply in an ordinary session with omitted or null composer', async () => {
    const sessionId = 'ordinary-quote-session'
    seedSession(sessionId, 'user', 'Ordinary session reply text.')

    const first = render(
      <TooltipProvider>
        <SessionView sessionId={sessionId} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('ordinary session with default composer')

    await selectAgentReply(first.container)
    expect(await screen.findByRole('button', { name: 'Quote' })).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Reply' })).toBeTruthy()

    document.getSelection()?.removeAllRanges()
    first.unmount()

    const second = render(
      <TooltipProvider>
        <SessionView sessionId={sessionId} composer={null} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('ordinary session with null composer')

    await selectAgentReply(second.container)
    expect(await screen.findByRole('button', { name: 'Quote' })).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Reply' })).toBeTruthy()
  })

  it('hides Quote and Reply in read-only subagent and archived sessions', async () => {
    const subagentId = 'readonly-subagent-session'
    seedSession(subagentId, 'subagent', 'Subagent reply text.')

    const subView = render(
      <TooltipProvider>
        <SessionView sessionId={subagentId} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('read-only subagent session')

    await selectAgentReply(subView.container)
    expect(screen.queryByRole('button', { name: 'Quote' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull()

    document.getSelection()?.removeAllRanges()
    subView.unmount()

    const archivedId = 'archived-readonly-session'
    seedSession(archivedId, 'user', 'Archived session reply text.', {
      summary: { archivedAt: NOW - 1_000 },
    })

    const archivedView = render(
      <TooltipProvider>
        <SessionView sessionId={archivedId} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('archived session')

    await selectAgentReply(archivedView.container)
    expect(screen.queryByRole('button', { name: 'Quote' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull()
  })
})
