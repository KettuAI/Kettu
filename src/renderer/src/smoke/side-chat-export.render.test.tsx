import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { AgentId, SessionSnapshot, SideChatEntry } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { exportSideChat, exportedSideChat } from '@renderer/features/session/export-conversation'
import SideChatPane from '@renderer/features/side-chat/side-chat-rail'
import { learnSessionHosts } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { useAgentsStore } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { seedStores, settle } from './fixtures'

document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())
MotionGlobalConfig.skipAnimations = true

const AGENT = 'codex' as AgentId
const MAIN_SECRET = 'MAIN_THREAD_SECRET_MUST_NEVER_APPEAR_IN_SIDE_CHAT_EXPORT'

function makeEntry(overrides: Partial<SideChatEntry> = {}): SideChatEntry {
  return {
    id: 'side-1',
    question: 'Which cache key does the middleware read?',
    quote: 'lookupSession(token)',
    agentId: AGENT,
    route: 'codex',
    status: 'answered',
    answer: 'It reads `session:<sha256(token)>` from the memory store.',
    steps: [{ kind: 'read', title: 'src/auth/middleware.ts' }],
    saw: null,
    error: null,
    askedAt: 1_770_000_000_000,
    answeredAt: 1_770_000_002_000,
    ...overrides,
  }
}

function makeSnapshot(
  sessionId: string,
  title: string,
  entries: SideChatEntry[],
  projectPath = '/Users/me/code/app',
  status: SessionSnapshot['session']['status'] = 'ready',
): SessionSnapshot {
  return {
    session: {
      id: sessionId,
      agentId: AGENT,
      projectPath,
      acpSessionId: `acp-${sessionId}`,
      status,
      title,
      role: null,
      provider: null,
      config: [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          category: 'model',
          value: 'gpt-5',
          choices: [{ value: 'gpt-5', name: 'GPT-5' }],
        },
      ],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 1_769_999_000_000,
      updatedAt: 1_770_000_002_000,
      parentId: null,
      origin: 'user',
      routine: null,
      bot: null,
      subagent: null,
      queue: [],
      queuePaused: false,
      sideChat: { route: 'codex', answerAgent: null, entries },
    },
    entries: [
      {
        kind: 'user',
        id: 'main-u1',
        content: [{ type: 'text', text: MAIN_SECRET }],
      },
      {
        kind: 'agent',
        id: 'main-a1',
        markdown: 'Main thread reply that must not be exported.',
        attachments: [],
        streaming: false,
      },
    ],
    seq: 1,
    older: 10,
    plan: null,
  }
}

const exportConversationMock =
  vi.fn<(title: string, markdown: string) => Promise<string | boolean>>()
const agentRequests = vi.fn<(method: string, params?: unknown) => Promise<unknown>>()
const remoteRequests =
  vi.fn<(hostId: string, method: string, params?: unknown) => Promise<unknown>>()

beforeEach(() => {
  seedStores()
  exportConversationMock.mockReset().mockResolvedValue('/tmp/exported.md')
  agentRequests.mockReset()
  remoteRequests.mockReset()

  Object.assign(window.kettu as unknown as Record<string, unknown>, {
    dialogs: {
      ...(window.kettu.dialogs ?? {}),
      exportConversation: exportConversationMock,
    },
    agents: {
      ...(window.kettu.agents ?? {}),
      request: agentRequests,
    },
    hosts: {
      ...(window.kettu.hosts ?? {}),
      request: remoteRequests,
    },
  })
})

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
})

it('exports only side chat entries with parent session provenance and excludes main conversation messages', async () => {
  const summary = useSessionsStore.getState().byId['pinned']!
  const snapshot = makeSnapshot('pinned', summary.title ?? 'Session pinned', [makeEntry()])
  agentRequests.mockImplementation(async (method) => {
    if (method === 'sessions.snapshot') return snapshot
    if (method === 'sessions.page') throw new Error('must never paginate main conversation')
    if (method === 'plugins.list') return { plugins: [] }
    return { agents: [] }
  })

  exportSideChat(summary)
  await vi.waitFor(() => expect(exportConversationMock).toHaveBeenCalledTimes(1))

  const [title, markdown] = exportConversationMock.mock.calls[0]!
  expect(title).toContain(summary.title!)
  expect(markdown).toContain(`# ${title}`)
  expect(markdown).toContain(`Side chat from: ${summary.title!}`)
  expect(markdown).toContain('Which cache key does the middleware read?')
  expect(markdown).toContain('lookupSession(token)')
  expect(markdown).toContain('session:<sha256(token)>')
  expect(markdown).not.toContain(MAIN_SECRET)
  expect(markdown).not.toContain('Main thread reply that must not be exported.')
  expect(agentRequests).not.toHaveBeenCalledWith('sessions.page', expect.anything())

  // Plugin format contract reuses the same side-chat export text.
  const forPlugin = exportedSideChat(summary)
  expect(forPlugin.of).toBe('conversation')
  expect(forPlugin.title).toBe(title)
  const pluginMarkdown = await forPlugin.text()
  expect(pluginMarkdown).toContain(`Side chat from: ${summary.title!}`)
  expect(pluginMarkdown).not.toContain(MAIN_SECRET)
})

it('exports a finished side chat from an archived session through the side chat menu', async () => {
  const archivedSummary: SessionSummary = {
    ...useSessionsStore.getState().byId['finished']!,
    id: 'archived-side',
    title: 'Archived billing fix',
    status: 'closed',
    archivedAt: 1_770_000_500_000,
    agentId: AGENT,
  }
  const finishedEntries: SideChatEntry[] = [
    makeEntry({
      id: 'ended-1',
      question: 'Was the retry backoff capped?',
      quote: null,
      status: 'answered',
      answer: 'Yes, capped at 30 seconds.',
      steps: [],
    }),
    makeEntry({
      id: 'ended-2',
      question: 'Check invoice webhook retries too.',
      quote: null,
      status: 'stopped',
      answer: 'Webhook retries stop after 5 attempts.',
      answeredAt: null,
      steps: [],
    }),
  ]
  const snapshot = makeSnapshot(
    'archived-side',
    'Archived billing fix',
    finishedEntries,
    archivedSummary.projectPath,
    'closed',
  )

  useSessionsStore.setState((s) => ({
    byId: { ...s.byId, 'archived-side': archivedSummary },
  }))
  useThreadsStore.setState({
    replicas: {
      'archived-side': {
        status: 'ready',
        older: null,
        loadingOlder: false,
        olderFailure: null,
        gap: null,
        state: {
          order: [],
          byId: {},
          session: snapshot.session,
        },
      },
    } as never,
  })
  agentRequests.mockImplementation(async (method) => {
    if (method === 'sessions.snapshot') return snapshot
    if (method === 'plugins.list') return { plugins: [] }
    return { agents: [] }
  })

  render(
    <TooltipProvider>
      <SideChatPane sessionId="archived-side" />
    </TooltipProvider>,
  )
  await settle()

  const moreBtn = screen.getByRole('button', { name: 'More' })
  fireEvent.click(moreBtn)
  await settle()

  const exportItem = screen.getByRole('menuitem', { name: /Export conversation/i })
  expect(exportItem.getAttribute('aria-disabled')).not.toBe('true')
  const clearItem = screen.getByRole('menuitem', { name: /Clear/i })
  expect(clearItem.getAttribute('aria-disabled')).toBe('true')

  fireEvent.click(exportItem)
  await vi.waitFor(() => expect(exportConversationMock).toHaveBeenCalledTimes(1))

  const [title, markdown] = exportConversationMock.mock.calls[0]!
  expect(title).toContain('Archived billing fix')
  expect(markdown).toContain('Side chat from: Archived billing fix')
  expect(markdown).toContain('Was the retry backoff capped?')
  expect(markdown).toContain('Yes, capped at 30 seconds.')
  expect(markdown).toContain('Webhook retries stop after 5 attempts.')
  expect(markdown).toContain('(Stopped)')
  expect(markdown).not.toContain(MAIN_SECRET)
})

it('exports side chat for a session on a paired remote computer and falls back to loaded replica if away', async () => {
  const remoteHostId = 'a'.repeat(32)
  const remoteSession: SessionSummary = {
    ...useSessionsStore.getState().byId['pinned']!,
    id: 'remote-side-1',
    title: 'Remote deploy audit',
    projectPath: onHost(remoteHostId, '/Users/dev/deploy'),
    agentId: AGENT,
  }
  learnSessionHosts(remoteHostId, ['remote-side-1'])
  useSessionsStore.setState((s) => ({
    byId: { ...s.byId, 'remote-side-1': remoteSession },
  }))
  useAgentsStore.setState((s) => ({
    hosts: {
      ...s.hosts,
      [remoteHostId]: {
        order: [AGENT],
        byId: { [AGENT]: { ...s.byId[AGENT]!, harnessName: 'Codex', name: 'Codex' } },
      },
    },
  }))
  const remoteSnapshot = makeSnapshot(
    'remote-side-1',
    'Remote deploy audit',
    [makeEntry({ question: 'Which port is bound?', answer: 'Loopback 127.0.0.1:8080.' })],
    '/Users/dev/deploy',
  )
  remoteRequests.mockImplementation(async (hostId, method) => {
    if (hostId === remoteHostId && method === 'sessions.snapshot') return remoteSnapshot
    if (method === 'plugins.list') return { plugins: [] }
    return { agents: [] }
  })

  exportSideChat(remoteSession)
  await vi.waitFor(() => expect(exportConversationMock).toHaveBeenCalledTimes(1))

  expect(remoteRequests).toHaveBeenCalledWith(remoteHostId, 'sessions.snapshot', {
    sessionId: 'remote-side-1',
  })
  const [, remoteMarkdown] = exportConversationMock.mock.calls[0]!
  expect(remoteMarkdown).toContain('Side chat from: Remote deploy audit')
  expect(remoteMarkdown).toContain('Agent: Codex')
  expect(remoteMarkdown).toContain('Project: /Users/dev/deploy')
  expect(remoteMarkdown).toContain('Loopback 127.0.0.1:8080.')
  expect(remoteMarkdown).not.toContain(remoteHostId)
  expect(remoteMarkdown).not.toContain(MAIN_SECRET)

  // Offline/away fallback: when sessions.snapshot fails, already-loaded side chat still exports.
  exportConversationMock.mockClear()
  useThreadsStore.setState({
    replicas: {
      'remote-side-1': {
        status: 'ready',
        older: null,
        loadingOlder: false,
        olderFailure: null,
        gap: null,
        state: { order: [], byId: {}, session: remoteSnapshot.session },
      },
    } as never,
  })
  remoteRequests.mockRejectedValue(new Error('Host offline'))

  exportSideChat(remoteSession)
  await vi.waitFor(() => expect(exportConversationMock).toHaveBeenCalledTimes(1))
  expect(exportConversationMock.mock.calls[0]![1]).toContain('Loopback 127.0.0.1:8080.')
})

it('disables Export conversation… in the side chat menu when there are no side chat entries', async () => {
  const emptySnapshot = makeSnapshot('pinned', 'Session pinned', [])
  useThreadsStore.setState({
    replicas: {
      pinned: {
        status: 'ready',
        older: null,
        loadingOlder: false,
        olderFailure: null,
        gap: null,
        state: { order: [], byId: {}, session: emptySnapshot.session },
      },
    } as never,
  })
  agentRequests.mockImplementation(async (method) => {
    if (method === 'plugins.list') return { plugins: [] }
    return { agents: [] }
  })

  render(
    <TooltipProvider>
      <SideChatPane sessionId="pinned" />
    </TooltipProvider>,
  )
  await settle()

  fireEvent.click(screen.getByRole('button', { name: 'More' }))
  await settle()

  const exportItem = screen.getByRole('menuitem', { name: /Export conversation/i })
  expect(exportItem.getAttribute('aria-disabled')).toBe('true')
})

it('preserves recorded answeredModel after switching parent model and omits Model for legacy entries without one (#11481)', async () => {
  const summary = useSessionsStore.getState().byId['pinned']!
  const choices = [
    { value: 'model-a', name: 'Model A' },
    { value: 'model-b', name: 'Model B' },
  ]
  const snapshotWithModel = (activeValue: string, entries: SideChatEntry[]): SessionSnapshot => {
    const base = makeSnapshot('pinned', summary.title ?? 'Session pinned', entries)
    return {
      ...base,
      session: {
        ...base.session,
        config: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            category: 'model',
            value: activeValue,
            choices,
          },
        ],
      },
    }
  }

  // 1. Entry with recorded answeredModel keeps Model A even after parent switches to Model B.
  const recordedEntry = makeEntry({ answeredModel: 'model-a' })
  let currentSnapshot = snapshotWithModel('model-a', [recordedEntry])
  agentRequests.mockImplementation(async (method) => {
    if (method === 'sessions.snapshot') return currentSnapshot
    if (method === 'plugins.list') return { plugins: [] }
    return { agents: [] }
  })

  const firstMarkdown = await exportedSideChat(summary).text()
  expect(firstMarkdown).toContain('- Model: Model A')

  currentSnapshot = snapshotWithModel('model-b', [recordedEntry])
  const secondMarkdown = await exportedSideChat(summary).text()
  expect(secondMarkdown).toContain('- Model: Model A')
  expect(secondMarkdown).not.toContain('- Model: Model B')

  // 2. Legacy entry with neither answeredModel nor explicit override omits the Model line instead of guessing.
  const legacyEntry = makeEntry()
  currentSnapshot = snapshotWithModel('model-b', [legacyEntry])
  const legacyMarkdown = await exportedSideChat(summary).text()
  expect(legacyMarkdown).not.toContain('- Model:')

  // 3. Explicit override without answeredModel stays unchanged when parent switches.
  const overrideEntry = makeEntry({ model: 'model-a' })
  currentSnapshot = snapshotWithModel('model-b', [overrideEntry])
  const overrideMarkdown = await exportedSideChat(summary).text()
  expect(overrideMarkdown).toContain('- Model: Model A')
  expect(overrideMarkdown).not.toContain('- Model: Model B')
})
