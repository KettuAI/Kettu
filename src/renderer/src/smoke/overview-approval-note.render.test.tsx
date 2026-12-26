import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentInboxItem } from '@shared/agent-inbox'
import type { SessionSummary } from '@shared/agent-host'
import type { BotDelivery } from '@shared/bot-delivery'
import type { BotRequest, BotView } from '@shared/bots'
import type { AgentId, PermissionOption, ToolEntry } from '@shared/thread'
import * as toastMod from '@renderer/components/ui/toast'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import OverviewPage from '@renderer/features/overview/overview-page'
import {
  resetInboxRequestsStore,
  useInboxRequestsStore,
} from '@renderer/features/overview/use-inbox-requests'
import { useOverviewUiStore } from '@renderer/features/overview/use-overview'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostsStore } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

interface RpcCall {
  method: string
  params: Record<string, unknown>
}

const NOW = 1_770_000_000_000
const PROJECT = '/Users/me/code/app'
const SESSION_ID = 'sess-note-test'
const PERM_ENTRY_ID = 'tool-perm-1'
const PERM_REQUEST_ID = 'req-perm-1'
const PLAN_ENTRY_ID = 'tool-plan-1'
const PLAN_REQUEST_ID = 'req-plan-1'
const BOT_ID = 'bot-1'
const BOT_REQ_ID = 'bot-req-1'
const BOT_WORK_SESSION_ID = 'bot-work-sess-1'

const PERM_OPTIONS: PermissionOption[] = [
  { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { id: 'reject-once', name: 'Deny', kind: 'reject_once', note: true },
]

const PLAN_OPTIONS: PermissionOption[] = [
  { id: 'exit-plan-default', name: 'Approve plan', kind: 'allow_once', preferred: true },
  { id: 'keep-planning', name: 'Keep planning', kind: 'reject_once', note: true },
]

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'claude-code' as AgentId,
    projectPath: PROJECT,
    scratch: false,
    title: `Session ${id}`,
    status: 'awaiting_permission',
    attention: 'permission',
    permissionCount: 1,
    createdAt: NOW - 60_000,
    updatedAt: NOW - 5_000,
    archivedAt: null,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: 'dev',
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    acpSessionId: `acp-${id}`,
    ...overrides,
  }
}

function makePermissionEntry(): ToolEntry {
  return {
    kind: 'tool',
    id: PERM_ENTRY_ID,
    title: 'Run shell command',
    toolKind: 'execute',
    status: 'pending',
    content: [],
    locations: [],
    rawInput: JSON.stringify({ command: 'npm test' }),
    permission: {
      requestId: PERM_REQUEST_ID,
      options: PERM_OPTIONS,
      reason: 'Run tests in project',
    },
    permissionResult: null,
  }
}

function makePlanEntry(): ToolEntry {
  return {
    kind: 'tool',
    id: PLAN_ENTRY_ID,
    title: 'Implementation plan',
    toolKind: 'think',
    status: 'pending',
    content: [],
    locations: [],
    permission: {
      requestId: PLAN_REQUEST_ID,
      options: PLAN_OPTIONS,
      plan: { markdown: '1. Update config\n2. Run checks', previous: null },
    },
    permissionResult: null,
  }
}

function makeBotDeliveryRequest(overrides: Partial<BotRequest> = {}): BotRequest {
  const delivery: BotDelivery = {
    summary: 'Fix overview approval note',
    checks: [{ name: 'typecheck', ok: true }],
    checksMs: 1200,
    rule: null,
    steps: [],
    base: 'dev',
    added: 12,
    removed: 3,
    files: 2,
    reportedAt: NOW - 2_000,
  }
  return {
    id: BOT_REQ_ID,
    botId: BOT_ID,
    title: 'Fix overview approval note',
    prompt: 'Fix the bug',
    source: { kind: 'main', sessionId: 'bot-main-1' },
    targetHostId: null,
    targetHostName: 'This Mac',
    targetPlatform: 'darwin',
    projectPath: PROJECT,
    projectName: 'app',
    agentId: 'claude-code' as AgentId,
    model: null,
    scope: { level: 'edit', web: false },
    visibility: 'bot_private',
    worktree: true,
    worktreeBase: 'dev',
    branch: 'bot/fix-12188',
    sessionId: BOT_WORK_SESSION_ID,
    status: 'delivered',
    summary: 'Done',
    error: null,
    dedupKey: null,
    createdAt: NOW - 120_000,
    updatedAt: NOW - 2_000,
    startedAt: NOW - 100_000,
    endedAt: NOW - 2_000,
    archivedAt: null,
    delivery,
    ...overrides,
  }
}

function seedBlockingEntry(entry: ToolEntry): void {
  const summary = makeSummary(SESSION_ID)
  useSessionsStore.setState({
    byId: { [SESSION_ID]: summary },
    loaded: true,
  })
  useThreadsStore.setState({
    replicas: {
      [SESSION_ID]: {
        status: 'ready',
        error: null,
        gap: null,
        older: 0,
        state: {
          order: [entry.id],
          byId: { [entry.id]: entry },
          session: {
            id: SESSION_ID,
            agentId: 'claude-code' as AgentId,
            projectPath: PROJECT,
            status: 'awaiting_permission',
            origin: 'user',
            parentId: null,
            title: summary.title,
            commands: [],
            config: [],
            queue: [],
          },
        },
      },
    } as never,
  })
  useInboxRequestsStore.setState({
    bySession: {
      [SESSION_ID]: {
        signature: `1:0:${entry.id}`,
        entries: [entry],
        askedAt: { [entry.id]: NOW - 5_000 },
        suggestions: [],
        loaded: true,
        error: null,
      },
    },
    versions: { [SESSION_ID]: 1 },
  })
}

function settlePermissionInStores(entryId: string, optionId: string, note?: string): void {
  const current = useThreadsStore.getState().replicas[SESSION_ID]?.state
  if (!current) return
  const existing = current.byId[entryId]
  if (!existing || existing.kind !== 'tool') return
  const opt = existing.permission?.options.find((o) => o.id === optionId)
  useThreadsStore.setState((s) => ({
    replicas: {
      ...s.replicas,
      [SESSION_ID]: {
        ...s.replicas[SESSION_ID],
        state: {
          ...current,
          byId: {
            ...current.byId,
            [entryId]: {
              ...existing,
              permission: null,
              permissionResult: {
                optionId,
                kind: opt?.kind ?? 'allow_once',
                ...(note ? { note } : {}),
              },
            },
          },
          session: {
            ...current.session,
            status: 'running',
          },
        },
      } as never,
    },
  }))
  useSessionsStore.setState((s) => ({
    byId: {
      ...s.byId,
      [SESSION_ID]: {
        ...s.byId[SESSION_ID]!,
        status: 'running',
        attention: 'none',
        permissionCount: 0,
      },
    },
  }))
  useInboxRequestsStore.setState((s) => ({
    bySession: {
      ...s.bySession,
      [SESSION_ID]: {
        ...s.bySession[SESSION_ID]!,
        entries: [],
      },
    },
  }))
}

function seedBotDelivery(request: BotRequest): void {
  const bot: BotView = {
    id: BOT_ID,
    name: 'Issue Bot',
    handle: 'issue-bot',
    avatar: 'fox',
    agentId: 'claude-code' as AgentId,
    model: null,
    mainSessionId: 'bot-main-1',
    chats: [{ id: 'chat-1', sessionId: 'bot-main-1', title: 'Main', archived: false }],
    defaultChatId: 'chat-1',
    grants: [],
    channels: [],
    webhooks: [],
    createdAt: NOW - 1_000_000,
    updatedAt: NOW - 2_000,
    runningCount: 0,
    waitingCount: 0,
    queuedCount: 0,
    failedCount: 0,
    deliveryCount: 1,
    activeProjects: [],
  } as unknown as BotView

  useSessionsStore.setState({ byId: {}, loaded: true })
  useInboxRequestsStore.setState({ bySession: {}, versions: {} })
  useBotsStore.setState({
    byId: { [BOT_ID]: bot },
    requestsById: { [request.id]: request },
    homes: { [BOT_ID]: null },
    loaded: true,
  })
}

let calls: RpcCall[] = []
let rpcImpl: (method: string, params: Record<string, unknown>) => Promise<unknown>

function installHostMock(
  handler: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): void {
  rpcImpl = handler
  const api = window.kettu as unknown as Record<string, unknown>
  const noop = () => () => {}
  const served = (fn: unknown) =>
    new Proxy({} as Record<PropertyKey, unknown>, {
      get: (_target, key) => (key === 'request' ? fn : noop),
    })
  api.agents = served((method: string, params: unknown) => {
    const rec = (params ?? {}) as Record<string, unknown>
    calls.push({ method, params: rec })
    return rpcImpl(method, rec)
  })
  api.hosts = served((_host: string, method: string, params: unknown) => {
    const rec = (params ?? {}) as Record<string, unknown>
    calls.push({ method, params: rec })
    return rpcImpl(method, rec)
  })
}

beforeEach(() => {
  applyLanguage('en')
  calls = []
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1200)
  seedStores()
  useAgentInboxStore.setState({ byId: {}, loaded: true })
  useOverviewUiStore.setState({
    tab: 'review',
    tabLocked: true,
    hostFilter: null,
    pickedOpen: null,
    pickedDone: null,
    enlargedKey: null,
    queueFilter: 'all',
    drawerOpen: false,
    deferredBlocking: {},
    recentDoneBlocking: [],
    dismissedAlerts: [],
  })
})

afterEach(() => {
  cleanup()
  useAgentInboxStore.setState({ byId: {}, loaded: false })
  resetInboxRequestsStore()
  useOverviewUiStore.setState({ recentDoneBlocking: [], pickedOpen: null })
  vi.restoreAllMocks()
})

describe('Overview approval follow-up notes (#12188)', () => {
  it('permission card: queues and steers the follow-up note when the chosen option accepts no note', async () => {
    seedBlockingEntry(makePermissionEntry())
    installHostMock(async (method, params) => {
      if (method === 'sessions.requests') {
        const entry = useThreadsStore.getState().replicas[SESSION_ID]?.state?.byId[PERM_ENTRY_ID]
        const waiting = entry?.kind === 'tool' && entry.permission !== null
        return {
          entries: waiting ? [entry] : [],
          askedAt: waiting ? { [PERM_ENTRY_ID]: NOW - 5_000 } : {},
          suggestions: [],
        }
      }
      if (method === 'permissions.respond') {
        settlePermissionInStores(
          PERM_ENTRY_ID,
          String(params.optionId),
          typeof params.note === 'string' ? params.note : undefined,
        )
        return undefined
      }
      if (method === 'sessions.prompt') {
        throw Object.assign(new Error('Session is busy'), { code: 'busy' })
      }
      if (method === 'sessions.queue') {
        return { itemId: 'queued-note-1' }
      }
      if (method === 'sessions.steer') {
        return undefined
      }
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = await screen.findByPlaceholderText('Optional note or revision feedback…')
    fireEvent.change(input, { target: { value: 'do not touch the config file' } })

    const allowBtn = screen.getByRole('button', { name: /Allow once/i })
    await act(async () => {
      allowBtn.click()
    })

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'sessions.steer')).toBe(true)
    })

    expect(calls.filter((c) => c.method === 'sessions.prompt')).toHaveLength(0)
    expect(calls.filter((c) => c.method === 'permissions.respond')).toHaveLength(1)
    expect(calls.find((c) => c.method === 'sessions.queue')?.params).toMatchObject({
      sessionId: SESSION_ID,
      content: [{ type: 'text', text: 'do not touch the config file' }],
    })
    expect(calls.find((c) => c.method === 'sessions.steer')?.params).toEqual({
      sessionId: SESSION_ID,
      itemId: 'queued-note-1',
    })
    await waitFor(() => {
      expect(useOverviewUiStore.getState().recentDoneBlocking[0]?.note).toBe(
        'do not touch the config file',
      )
    })
  })

  it('permission card: keeps note text, reports partial failure, blocks duplicate answers, and omits unsent note from history when note send fails', async () => {
    seedBlockingEntry(makePermissionEntry())
    installHostMock(async (method, params) => {
      if (method === 'sessions.requests') {
        const entry = useThreadsStore.getState().replicas[SESSION_ID]?.state?.byId[PERM_ENTRY_ID]
        const waiting = entry?.kind === 'tool' && entry.permission !== null
        return {
          entries: waiting ? [entry] : [],
          askedAt: waiting ? { [PERM_ENTRY_ID]: NOW - 5_000 } : {},
          suggestions: [],
        }
      }
      if (method === 'permissions.respond') {
        settlePermissionInStores(PERM_ENTRY_ID, String(params.optionId))
        return undefined
      }
      if (method === 'sessions.queue') {
        throw Object.assign(new Error('Bot work sessions are read-only'), { code: 'restricted' })
      }
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = (await screen.findByPlaceholderText(
      'Optional note or revision feedback…',
    )) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'keep config intact' } })

    await act(async () => {
      screen.getByRole('button', { name: /Allow once/i }).click()
    })

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(/approved.*note/i)
    })

    // Note stays in input field for the user.
    const keptInput = screen.getByDisplayValue('keep config intact') as HTMLInputElement
    expect(keptInput.value).toBe('keep config intact')
    // Approval button is gone so the permission cannot be answered a second time.
    expect(screen.queryByRole('button', { name: /Allow once/i })).toBeNull()
    expect(calls.filter((c) => c.method === 'permissions.respond')).toHaveLength(1)
    // Resolved history records the approval WITHOUT the unsent note.
    const done = useOverviewUiStore.getState().recentDoneBlocking
    expect(done).toHaveLength(1)
    expect(done[0]?.note).toBeUndefined()
  })

  it('plan card: queues and steers the follow-up note on approval', async () => {
    seedBlockingEntry(makePlanEntry())
    installHostMock(async (method, params) => {
      if (method === 'sessions.requests') {
        const entry = useThreadsStore.getState().replicas[SESSION_ID]?.state?.byId[PLAN_ENTRY_ID]
        const waiting = entry?.kind === 'tool' && entry.permission !== null
        return {
          entries: waiting ? [entry] : [],
          askedAt: waiting ? { [PLAN_ENTRY_ID]: NOW - 5_000 } : {},
          suggestions: [],
        }
      }
      if (method === 'permissions.respond') {
        settlePermissionInStores(PLAN_ENTRY_ID, String(params.optionId))
        return undefined
      }
      if (method === 'sessions.prompt') {
        throw Object.assign(new Error('Session is busy'), { code: 'busy' })
      }
      if (method === 'sessions.queue') {
        return { itemId: 'queued-plan-note-1' }
      }
      if (method === 'sessions.steer') {
        return undefined
      }
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = await screen.findByPlaceholderText(
      'Optional revision notes, or leave blank to approve…',
    )
    fireEvent.change(input, { target: { value: 'skip step 2 for now' } })

    await act(async () => {
      screen.getByRole('button', { name: /Approve plan/i }).click()
    })

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'sessions.steer')).toBe(true)
    })

    expect(calls.filter((c) => c.method === 'sessions.prompt')).toHaveLength(0)
    expect(calls.find((c) => c.method === 'sessions.queue')?.params).toMatchObject({
      sessionId: SESSION_ID,
      content: [{ type: 'text', text: 'skip step 2 for now' }],
    })
    expect(calls.find((c) => c.method === 'sessions.steer')?.params).toEqual({
      sessionId: SESSION_ID,
      itemId: 'queued-plan-note-1',
    })
    await waitFor(() => {
      expect(useOverviewUiStore.getState().recentDoneBlocking[0]?.note).toBe('skip step 2 for now')
    })
  })

  it('plan card: keeps note text, reports partial failure, and omits unsent note from history when note send fails', async () => {
    seedBlockingEntry(makePlanEntry())
    installHostMock(async (method, params) => {
      if (method === 'sessions.requests') {
        const entry = useThreadsStore.getState().replicas[SESSION_ID]?.state?.byId[PLAN_ENTRY_ID]
        const waiting = entry?.kind === 'tool' && entry.permission !== null
        return {
          entries: waiting ? [entry] : [],
          askedAt: waiting ? { [PLAN_ENTRY_ID]: NOW - 5_000 } : {},
          suggestions: [],
        }
      }
      if (method === 'permissions.respond') {
        settlePermissionInStores(PLAN_ENTRY_ID, String(params.optionId))
        return undefined
      }
      if (method === 'sessions.queue') {
        throw Object.assign(new Error('Session closed'), { code: 'busy' })
      }
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = await screen.findByPlaceholderText(
      'Optional revision notes, or leave blank to approve…',
    )
    fireEvent.change(input, { target: { value: 'do not modify tests' } })

    await act(async () => {
      screen.getByRole('button', { name: /Approve plan/i }).click()
    })

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(/approved.*note/i)
    })

    expect((screen.getByDisplayValue('do not modify tests') as HTMLInputElement).value).toBe(
      'do not modify tests',
    )
    expect(screen.queryByRole('button', { name: /Approve plan/i })).toBeNull()
    expect(calls.filter((c) => c.method === 'permissions.respond')).toHaveLength(1)
    const done = useOverviewUiStore.getState().recentDoneBlocking
    expect(done).toHaveLength(1)
    expect(done[0]?.note).toBeUndefined()
  })

  it('bot delivery card: sends the note with bots.deliveryAction on merge without calling sessions.prompt on a read-only work session', async () => {
    const req = makeBotDeliveryRequest()
    seedBotDelivery(req)
    installHostMock(async (method, params) => {
      if (method === 'bots.deliveryAction') {
        return {
          ...req,
          delivery: {
            ...req.delivery!,
            choice: params.action,
            steps: [
              { kind: 'push', state: 'todo' },
              { kind: 'merge', state: 'todo' },
            ],
          },
        }
      }
      if (method === 'sessions.prompt' || method === 'sessions.queue') {
        throw Object.assign(new Error('Bot work sessions are read-only'), { code: 'restricted' })
      }
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = await screen.findByPlaceholderText('Optional note or revision feedback…')
    fireEvent.change(input, { target: { value: 'squash into one commit' } })

    await act(async () => {
      screen.getByRole('button', { name: /Merge into dev/i }).click()
    })

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'bots.deliveryAction')).toBe(true)
    })

    expect(calls.find((c) => c.method === 'bots.deliveryAction')?.params).toMatchObject({
      requestId: BOT_REQ_ID,
      action: 'merge',
      note: 'squash into one commit',
    })
    expect(calls.filter((c) => c.method === 'sessions.prompt')).toHaveLength(0)
    await waitFor(() => {
      expect(useOverviewUiStore.getState().recentDoneBlocking[0]?.note).toBe(
        'squash into one commit',
      )
    })
  })

  it('bot delivery card: keeps note text, reports partial failure, and omits unsent note from history when note cannot be delivered', async () => {
    const req = makeBotDeliveryRequest()
    seedBotDelivery(req)
    installHostMock(async (method, params) => {
      if (method === 'worktrees.inspect') {
        return {
          clean: true,
          ahead: 0,
          behind: 0,
          untracked: 0,
          staged: 0,
          unstaged: 0,
          merged: true,
        }
      }
      if (method === 'bots.deliveryAction') {
        return {
          ...req,
          delivery: {
            ...req.delivery!,
            choice: params.action,
            cleanedAt: NOW,
          },
        }
      }
      if (method === 'sessions.prompt' || method === 'sessions.queue') {
        throw Object.assign(new Error('Bot work sessions are read-only'), { code: 'restricted' })
      }
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = await screen.findByPlaceholderText('Optional note or revision feedback…')
    fireEvent.change(input, { target: { value: 'redo this differently next week' } })

    await act(async () => {
      screen.getByRole('button', { name: /Discard worktree/i }).click()
    })

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(/note/i)
    })

    expect(
      (screen.getByDisplayValue('redo this differently next week') as HTMLInputElement).value,
    ).toBe('redo this differently next week')
    expect(screen.queryByRole('button', { name: /Discard worktree/i })).toBeNull()
    expect(calls.filter((c) => c.method === 'bots.deliveryAction')).toHaveLength(1)
    const done = useOverviewUiStore.getState().recentDoneBlocking
    expect(done).toHaveLength(1)
    expect(done[0]?.note).toBeUndefined()
  })

  it('permission card: keeps inline note inside permissions.respond when the chosen option accepts a note', async () => {
    seedBlockingEntry(makePermissionEntry())
    installHostMock(async (method, params) => {
      if (method === 'sessions.requests') {
        const entry = useThreadsStore.getState().replicas[SESSION_ID]?.state?.byId[PERM_ENTRY_ID]
        const waiting = entry?.kind === 'tool' && entry.permission !== null
        return {
          entries: waiting ? [entry] : [],
          askedAt: waiting ? { [PERM_ENTRY_ID]: NOW - 5_000 } : {},
          suggestions: [],
        }
      }
      if (method === 'permissions.respond') {
        settlePermissionInStores(
          PERM_ENTRY_ID,
          String(params.optionId),
          typeof params.note === 'string' ? params.note : undefined,
        )
        return undefined
      }
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = await screen.findByPlaceholderText('Optional note or revision feedback…')
    fireEvent.change(input, { target: { value: 'use pnpm vitest instead' } })

    await act(async () => {
      screen.getByRole('button', { name: /^Deny$/i }).click()
    })

    await waitFor(() => {
      expect(calls.filter((c) => c.method === 'permissions.respond')).toHaveLength(1)
    })
    expect(calls.find((c) => c.method === 'permissions.respond')?.params).toMatchObject({
      sessionId: SESSION_ID,
      requestId: PERM_REQUEST_ID,
      optionId: 'reject-once',
      note: 'use pnpm vitest instead',
    })
    expect(calls.filter((c) => c.method === 'sessions.queue')).toHaveLength(0)
    await waitFor(() => {
      expect(useOverviewUiStore.getState().recentDoneBlocking[0]?.note).toBe(
        'use pnpm vitest instead',
      )
    })
  })

  it('permission card: retrying a failed note sends only the note without re-answering permission and updates resolved history', async () => {
    seedBlockingEntry(makePermissionEntry())
    let queueAttempts = 0
    installHostMock(async (method, params) => {
      if (method === 'sessions.requests') {
        const entry = useThreadsStore.getState().replicas[SESSION_ID]?.state?.byId[PERM_ENTRY_ID]
        const waiting = entry?.kind === 'tool' && entry.permission !== null
        return {
          entries: waiting ? [entry] : [],
          askedAt: waiting ? { [PERM_ENTRY_ID]: NOW - 5_000 } : {},
          suggestions: [],
        }
      }
      if (method === 'permissions.respond') {
        settlePermissionInStores(PERM_ENTRY_ID, String(params.optionId))
        return undefined
      }
      if (method === 'sessions.queue') {
        queueAttempts += 1
        if (queueAttempts === 1) {
          throw Object.assign(new Error('Temporary network error'), { code: 'unavailable' })
        }
        return { itemId: 'queued-retry-1' }
      }
      if (method === 'sessions.steer') return undefined
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = await screen.findByPlaceholderText('Optional note or revision feedback…')
    fireEvent.change(input, { target: { value: 'keep lockfile untouched' } })

    await act(async () => {
      screen.getByRole('button', { name: /Allow once/i }).click()
    })

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(/approved.*note/i)
    })
    expect(useOverviewUiStore.getState().recentDoneBlocking[0]?.note).toBeUndefined()

    await act(async () => {
      screen.getByRole('button', { name: /Retry sending note/i }).click()
    })

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'sessions.steer')).toBe(true)
    })
    expect(calls.filter((c) => c.method === 'permissions.respond')).toHaveLength(1)
    expect(calls.filter((c) => c.method === 'sessions.queue')).toHaveLength(2)
    await waitFor(() => {
      expect(useOverviewUiStore.getState().recentDoneBlocking[0]?.note).toBe(
        'keep lockfile untouched',
      )
    })
  })

  it('bot delivery card: when merge already converged without messaging the bot, read-only fallback surfaces note failure cleanly', async () => {
    const req = makeBotDeliveryRequest()
    seedBotDelivery(req)
    installHostMock(async (method) => {
      if (method === 'bots.deliveryAction') {
        return {
          ...req,
          delivery: {
            ...req.delivery!,
            choice: 'merge',
            cleanedAt: NOW,
          },
        }
      }
      if (method === 'sessions.queue') {
        throw Object.assign(new Error('Bot work sessions are read-only'), { code: 'restricted' })
      }
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = await screen.findByPlaceholderText('Optional note or revision feedback…')
    fireEvent.change(input, { target: { value: 'please also tag release' } })

    await act(async () => {
      screen.getByRole('button', { name: /Merge into dev/i }).click()
    })

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(/delivery action submitted.*note/i)
    })
    expect(screen.getByRole('alert').textContent).toContain('Bot work sessions are read-only')
    expect((screen.getByDisplayValue('please also tag release') as HTMLInputElement).value).toBe(
      'please also tag release',
    )
    expect(screen.queryByRole('button', { name: /Merge into dev/i })).toBeNull()
    expect(calls.filter((c) => c.method === 'bots.deliveryAction')).toHaveLength(1)
    expect(useOverviewUiStore.getState().recentDoneBlocking[0]?.note).toBeUndefined()
  })

  it('bot delivery card: on a 0.1.110 remote host, omits note from bots.deliveryAction and falls back to kept-note warning when read-only', async () => {
    const remoteHostId = 'host-old-01110'
    const remoteBotId = `kettu-host:${remoteHostId}:${BOT_ID}`
    const req = makeBotDeliveryRequest({
      botId: remoteBotId,
      targetHostId: remoteHostId,
      sessionId: `kettu-host:${remoteHostId}:${BOT_WORK_SESSION_ID}`,
    })
    seedBotDelivery(req)
    useBotsStore.setState((s) => ({
      byId: { [remoteBotId]: { ...s.byId[BOT_ID]!, id: remoteBotId } },
      requestsById: { [req.id]: req },
      homes: { [remoteBotId]: remoteHostId },
      loaded: true,
    }))
    useHostsStore.setState({
      status: {
        self: { name: 'Local', platform: 'darwin', version: '0.1.111', model: 'Mac' },
        hosts: [
          {
            id: remoteHostId,
            publicKey: 'key-old',
            name: 'Older Mac',
            platform: 'darwin',
            version: '0.1.110',
            addresses: [],
            deviceName: 'Older Mac',
            addedAt: NOW - 86_400_000,
            lastOnlineAt: NOW - 1_000,
            removed: false,
            connection: { state: 'connected', route: 'direct', rttMs: 5 },
          },
        ],
      } as never,
    })

    installHostMock(async (method, params) => {
      if (method === 'bots.deliveryAction') {
        return {
          ...req,
          botId: BOT_ID,
          delivery: {
            ...req.delivery!,
            choice: params.action,
            steps: [
              { kind: 'push', state: 'todo' },
              { kind: 'merge', state: 'todo' },
            ],
          },
        }
      }
      if (method === 'sessions.queue') {
        throw Object.assign(new Error('Bot work sessions are read-only'), { code: 'restricted' })
      }
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = await screen.findByPlaceholderText('Optional note or revision feedback…')
    fireEvent.change(input, { target: { value: 'leave changelog untouched' } })

    await act(async () => {
      screen.getByRole('button', { name: /Merge into dev/i }).click()
    })

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(/delivery action submitted.*note/i)
    })

    const deliveryCall = calls.find((c) => c.method === 'bots.deliveryAction')
    expect(deliveryCall?.params).toEqual({ requestId: BOT_REQ_ID, action: 'merge' })
    expect(deliveryCall?.params).not.toHaveProperty('note')
    expect((screen.getByDisplayValue('leave changelog untouched') as HTMLInputElement).value).toBe(
      'leave changelog untouched',
    )
    expect(screen.queryByRole('button', { name: /Merge into dev/i })).toBeNull()
    expect(useOverviewUiStore.getState().recentDoneBlocking[0]?.note).toBeUndefined()
  })

  it('permission card: keeps original disabled buttons while first send is in-flight, and warns with raw note without pulling back if user switched cards before failure', async () => {
    const secondSessionId = 'sess-second-perm'
    const secondEntry: ToolEntry = {
      kind: 'tool',
      id: 'tool-perm-2',
      title: 'Install dependencies',
      toolKind: 'execute',
      status: 'pending',
      content: [],
      locations: [],
      rawInput: JSON.stringify({ command: 'pnpm install' }),
      permission: {
        requestId: 'req-perm-2',
        options: PERM_OPTIONS,
      },
      permissionResult: null,
    }
    const firstEntry = makePermissionEntry()
    seedBlockingEntry(firstEntry)
    const secondSummary = makeSummary(secondSessionId, { title: 'Second session' })
    useSessionsStore.setState((s) => ({
      byId: { ...s.byId, [secondSessionId]: secondSummary },
    }))
    useThreadsStore.setState((s) => ({
      replicas: {
        ...s.replicas,
        [secondSessionId]: {
          status: 'ready',
          error: null,
          gap: null,
          older: 0,
          state: {
            order: [secondEntry.id],
            byId: { [secondEntry.id]: secondEntry },
            session: {
              id: secondSessionId,
              agentId: 'claude-code' as AgentId,
              projectPath: PROJECT,
              status: 'awaiting_permission',
              origin: 'user',
              parentId: null,
              title: secondSummary.title,
              commands: [],
              config: [],
              queue: [],
            },
          },
        } as never,
      },
    }))
    useInboxRequestsStore.setState((s) => ({
      bySession: {
        ...s.bySession,
        [secondSessionId]: {
          signature: `1:0:${secondEntry.id}`,
          entries: [secondEntry],
          askedAt: { [secondEntry.id]: NOW - 2_000 },
          suggestions: [],
          loaded: true,
          error: null,
        },
      },
      versions: { ...s.versions, [secondSessionId]: 1 },
    }))

    let rejectQueue!: (err: Error) => void
    const queuePending = new Promise<void>((_, reject) => {
      rejectQueue = reject
    })
    const toastSpy = vi.spyOn(toastMod, 'toast')

    installHostMock(async (method, params) => {
      if (method === 'sessions.requests') {
        const sid = String(params.sessionId)
        const entryId = sid === SESSION_ID ? PERM_ENTRY_ID : secondEntry.id
        const entry = useThreadsStore.getState().replicas[sid]?.state?.byId[entryId]
        const waiting = entry?.kind === 'tool' && entry.permission !== null
        return {
          entries: waiting ? [entry] : [],
          askedAt: waiting ? { [entryId]: sid === SESSION_ID ? NOW - 5_000 : NOW - 2_000 } : {},
          suggestions: [],
        }
      }
      if (method === 'permissions.respond') {
        settlePermissionInStores(PERM_ENTRY_ID, String(params.optionId))
        return undefined
      }
      if (method === 'sessions.queue') {
        await queuePending
        return { itemId: 'q-1' }
      }
      return undefined
    })

    try {
      render(
        <TooltipProvider>
          <OverviewPage />
        </TooltipProvider>,
      )
      await settle()

      // Explicitly select the first permission card so ordering assumptions cannot drift.
      await act(async () => {
        screen.getAllByText(/npm test/)[0]!.click()
      })

      const input = await screen.findByPlaceholderText('Optional note or revision feedback…')
      fireEvent.change(input, { target: { value: 'keep tests targeted' } })

      await act(async () => {
        screen.getByRole('button', { name: /Allow once/i }).click()
      })

      // While first follow-up send is still in-flight: do NOT flash Retry/Done; keep original Allow button disabled.
      await waitFor(() => {
        expect(calls.some((c) => c.method === 'sessions.queue')).toBe(true)
      })
      expect(screen.queryByRole('button', { name: /Retry sending note/i })).toBeNull()
      expect(screen.queryByRole('button', { name: /^Done$/i })).toBeNull()
      expect(
        (screen.getByRole('button', { name: /Allow once/i }) as HTMLButtonElement).disabled,
      ).toBe(true)

      // Switch to the second card while the first follow-up note is still in-flight.
      await act(async () => {
        screen.getAllByText(/pnpm install/)[0]!.click()
      })
      await waitFor(() => {
        expect(screen.getAllByText(/pnpm install/).length).toBeGreaterThanOrEqual(2)
      })

      // Now fail the in-flight note send.
      await act(async () => {
        rejectQueue(new Error('Session closed'))
        await Promise.resolve()
      })

      await waitFor(() => {
        expect(toastSpy).toHaveBeenCalledWith(
          expect.stringMatching(/approved.*note could not be delivered/i),
          undefined,
          expect.objectContaining({ tone: 'warning', description: 'keep tests targeted' }),
        )
      })

      // Current card remains the second card; not pulled back to the settled first card.
      expect(screen.getAllByText(/pnpm install/).length).toBeGreaterThanOrEqual(2)
      expect(screen.queryByRole('alert')).toBeNull()
      expect(calls.filter((c) => c.method === 'permissions.respond')).toHaveLength(1)
      expect(useOverviewUiStore.getState().recentDoneBlocking[0]?.note).toBeUndefined()
    } finally {
      toastSpy.mockRestore()
    }
  })

  it('bot delivery card: keeps original disabled buttons while fallback send is in-flight, and warns with raw note without pulling back if user switched cards before failure', async () => {
    const req = makeBotDeliveryRequest()
    seedBotDelivery(req)
    // Add a second review card (a permission request) so the user can switch to it while in-flight.
    const secondEntry: ToolEntry = {
      kind: 'tool',
      id: 'tool-perm-other',
      title: 'Inspect build output',
      toolKind: 'execute',
      status: 'pending',
      content: [],
      locations: [],
      rawInput: JSON.stringify({ command: 'ls -la dist' }),
      permission: {
        requestId: 'req-perm-other',
        options: PERM_OPTIONS,
      },
      permissionResult: null,
    }
    const secondSummary = makeSummary('sess-other-for-bot', { title: 'Other session' })
    useSessionsStore.setState((s) => ({
      byId: { ...s.byId, [secondSummary.id]: secondSummary },
    }))
    useThreadsStore.setState((s) => ({
      replicas: {
        ...s.replicas,
        [secondSummary.id]: {
          status: 'ready',
          error: null,
          gap: null,
          older: 0,
          state: {
            order: [secondEntry.id],
            byId: { [secondEntry.id]: secondEntry },
            session: {
              id: secondSummary.id,
              agentId: 'claude-code' as AgentId,
              projectPath: PROJECT,
              status: 'awaiting_permission',
              origin: 'user',
              parentId: null,
              title: secondSummary.title,
              commands: [],
              config: [],
              queue: [],
            },
          },
        } as never,
      },
    }))
    useInboxRequestsStore.setState({
      bySession: {
        [secondSummary.id]: {
          signature: `1:0:${secondEntry.id}`,
          entries: [secondEntry],
          askedAt: { [secondEntry.id]: NOW - 1_000 },
          suggestions: [],
          loaded: true,
          error: null,
        },
      },
      versions: { [secondSummary.id]: 1 },
    })

    let rejectQueue!: (err: Error) => void
    const queuePending = new Promise<void>((_, reject) => {
      rejectQueue = reject
    })
    const toastSpy = vi.spyOn(toastMod, 'toast')

    installHostMock(async (method, params) => {
      if (method === 'sessions.requests') {
        const sid = String(params.sessionId)
        if (sid === secondSummary.id) {
          return {
            entries: [secondEntry],
            askedAt: { [secondEntry.id]: NOW - 1_000 },
            suggestions: [],
          }
        }
        return { entries: [], askedAt: {}, suggestions: [] }
      }
      if (method === 'bots.deliveryAction') {
        // Converged merge -> skips work-session message, triggering fallback sendNote.
        return {
          ...req,
          delivery: {
            ...req.delivery!,
            choice: 'merge',
            steps: [
              { kind: 'merge', state: 'done', into: 'dev' },
              { kind: 'cleanup', state: 'done' },
            ],
            cleanedAt: NOW,
          },
        }
      }
      if (method === 'sessions.queue') {
        await queuePending
        return { itemId: 'q-1' }
      }
      return undefined
    })

    try {
      render(
        <TooltipProvider>
          <OverviewPage />
        </TooltipProvider>,
      )
      await settle()

      // Pick the Bot delivery card explicitly (permission items sort ahead of deliveries).
      await act(async () => {
        screen.getByText(/Fix overview approval note/i).click()
      })
      const mergeBtn = await screen.findByRole('button', { name: /Merge into dev/i })
      const input = screen.getByPlaceholderText('Optional note or revision feedback…')
      fireEvent.change(input, { target: { value: 'do not squash commits' } })

      await act(async () => {
        mergeBtn.click()
      })

      // While fallback sendNote is still in-flight: do NOT flash Retry/Done; keep Merge button disabled.
      await waitFor(() => {
        expect(calls.some((c) => c.method === 'sessions.queue')).toBe(true)
      })
      expect(screen.queryByRole('button', { name: /Retry sending note/i })).toBeNull()
      expect(screen.queryByRole('button', { name: /^Done$/i })).toBeNull()
      expect(
        (screen.getByRole('button', { name: /Merge into dev/i }) as HTMLButtonElement).disabled,
      ).toBe(true)

      // Switch to the other card while fallback sendNote is still in-flight.
      await act(async () => {
        screen.getAllByText(/ls -la dist/)[0]!.click()
      })
      await waitFor(() => {
        expect(screen.getAllByText(/ls -la dist/).length).toBeGreaterThanOrEqual(2)
      })

      // Fail the in-flight fallback sendNote.
      await act(async () => {
        rejectQueue(
          Object.assign(new Error('Bot work sessions are read-only'), { code: 'restricted' }),
        )
        await Promise.resolve()
      })

      await waitFor(() => {
        expect(toastSpy).toHaveBeenCalledWith(
          expect.stringMatching(/delivery action submitted.*note could not be delivered/i),
          undefined,
          expect.objectContaining({ tone: 'warning', description: 'do not squash commits' }),
        )
      })

      // Current card remains the permission card; not pulled back to the settled delivery card.
      expect(screen.getAllByText(/ls -la dist/).length).toBeGreaterThanOrEqual(2)
      expect(screen.queryByRole('alert')).toBeNull()
      expect(calls.filter((c) => c.method === 'bots.deliveryAction')).toHaveLength(1)
      expect(useOverviewUiStore.getState().recentDoneBlocking[0]?.note).toBeUndefined()
    } finally {
      toastSpy.mockRestore()
    }
  })

  it('pinned note-failed card: L shortcut does not mark Later, and reopening a resolved message clears the pin', async () => {
    seedBlockingEntry(makePermissionEntry())
    const doneMsg: AgentInboxItem = {
      id: 'msg-done-1',
      sessionId: SESSION_ID,
      projectPath: PROJECT,
      kind: 'hand_off',
      renderKind: 'question',
      title: 'Check staging config',
      context: 'Should we keep the staging feature flag enabled?',
      taskTitle: 'App',
      unread: false,
      status: 'done',
      done: { answer: { text: 'Yes' }, at: NOW - 10_000 },
      createdAt: NOW - 30_000,
      updatedAt: NOW - 10_000,
    }
    useAgentInboxStore.setState({
      byId: { [doneMsg.id]: doneMsg },
      hosts: { [doneMsg.id]: null },
      loaded: true,
    })

    installHostMock(async (method, params) => {
      if (method === 'sessions.requests') {
        const entry = useThreadsStore.getState().replicas[SESSION_ID]?.state?.byId[PERM_ENTRY_ID]
        const waiting = entry?.kind === 'tool' && entry.permission !== null
        return {
          entries: waiting ? [entry] : [],
          askedAt: waiting ? { [PERM_ENTRY_ID]: NOW - 5_000 } : {},
          suggestions: [],
        }
      }
      if (method === 'permissions.respond') {
        settlePermissionInStores(PERM_ENTRY_ID, String(params.optionId))
        return undefined
      }
      if (method === 'sessions.queue') {
        throw new Error('Session closed')
      }
      if (method === 'agentInbox.reopen') {
        return {
          item: {
            ...doneMsg,
            status: 'open',
            done: undefined,
            updatedAt: NOW,
          },
        }
      }
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = await screen.findByPlaceholderText('Optional note or revision feedback…')
    fireEvent.change(input, { target: { value: 'recheck env vars' } })

    await act(async () => {
      screen.getByRole('button', { name: /Allow once/i }).click()
    })

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(
        /approved.*note could not be delivered/i,
      )
    })

    // Pressing L while pinned in note-failed state must not open Later or defer the settled entry.
    await act(async () => {
      fireEvent.keyDown(window, { key: 'l' })
    })
    expect(useOverviewUiStore.getState().deferredBlocking).toEqual({})
    expect(screen.getByRole('alert').textContent).toMatch(/approved.*note could not be delivered/i)

    // Switch to Resolved view and reopen the resolved message; pin must clear so the reopened message takes focus.
    await act(async () => {
      screen.getByRole('button', { name: /Resolved/i }).click()
    })
    const reopenBtn = await screen.findByRole('button', { name: /^Reopen$/i })
    await act(async () => {
      reopenBtn.click()
    })

    await waitFor(() => {
      expect(screen.getByText(/Should we keep the staging feature flag enabled/i)).toBeTruthy()
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('permission card: clears pin on switching to Resolved and back after note failure so Allow does not reappear', async () => {
    seedBlockingEntry(makePermissionEntry())
    installHostMock(async (method, params) => {
      if (method === 'sessions.requests') {
        const entry = useThreadsStore.getState().replicas[SESSION_ID]?.state?.byId[PERM_ENTRY_ID]
        const waiting = entry?.kind === 'tool' && entry.permission !== null
        return {
          entries: waiting ? [entry] : [],
          askedAt: waiting ? { [PERM_ENTRY_ID]: NOW - 5_000 } : {},
          suggestions: [],
        }
      }
      if (method === 'permissions.respond') {
        settlePermissionInStores(PERM_ENTRY_ID, String(params.optionId))
        return undefined
      }
      if (method === 'sessions.queue') {
        throw new Error('Session closed')
      }
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = await screen.findByPlaceholderText('Optional note or revision feedback…')
    fireEvent.change(input, { target: { value: 'do not run e2e' } })

    await act(async () => {
      screen.getByRole('button', { name: /Allow once/i }).click()
    })
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(
        /approved.*note could not be delivered/i,
      )
    })

    // Switch to Resolved tab, then back to Needs review.
    await act(async () => {
      screen.getByRole('button', { name: /Resolved/i }).click()
    })
    await act(async () => {
      screen.getByRole('button', { name: /Needs review/i }).click()
    })

    expect(screen.queryByRole('button', { name: /Allow once/i })).toBeNull()
    expect(calls.filter((c) => c.method === 'permissions.respond')).toHaveLength(1)
  })

  it('permission card: clears pin when switching to Resolved mid-flight and note later succeeds', async () => {
    seedBlockingEntry(makePermissionEntry())
    let resolveQueue!: () => void
    const queuePending = new Promise<void>((resolve) => {
      resolveQueue = resolve
    })

    installHostMock(async (method, params) => {
      if (method === 'sessions.requests') {
        const entry = useThreadsStore.getState().replicas[SESSION_ID]?.state?.byId[PERM_ENTRY_ID]
        const waiting = entry?.kind === 'tool' && entry.permission !== null
        return {
          entries: waiting ? [entry] : [],
          askedAt: waiting ? { [PERM_ENTRY_ID]: NOW - 5_000 } : {},
          suggestions: [],
        }
      }
      if (method === 'permissions.respond') {
        settlePermissionInStores(PERM_ENTRY_ID, String(params.optionId))
        return undefined
      }
      if (method === 'sessions.queue') {
        await queuePending
        return { itemId: 'q-mid-1' }
      }
      if (method === 'sessions.steer') {
        return undefined
      }
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = await screen.findByPlaceholderText('Optional note or revision feedback…')
    fireEvent.change(input, { target: { value: 'keep logs concise' } })

    await act(async () => {
      screen.getByRole('button', { name: /Allow once/i }).click()
    })
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'sessions.queue')).toBe(true)
    })

    // Leave to Resolved while sendNote is still in-flight.
    await act(async () => {
      screen.getByRole('button', { name: /Resolved/i }).click()
    })

    // Now let sendNote succeed in the background.
    await act(async () => {
      resolveQueue()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'sessions.steer')).toBe(true)
    })

    // Return to Needs review: old settled card must NOT reappear.
    await act(async () => {
      screen.getByRole('button', { name: /Needs review/i }).click()
    })

    expect(screen.queryByRole('button', { name: /Allow once/i })).toBeNull()
    expect(calls.filter((c) => c.method === 'permissions.respond')).toHaveLength(1)
  })

  it('bot delivery card: clears pin on switching to Resolved and back after note failure so Merge does not reappear', async () => {
    const req = makeBotDeliveryRequest()
    seedBotDelivery(req)

    installHostMock(async (method) => {
      if (method === 'bots.deliveryAction') {
        return {
          ...req,
          delivery: {
            ...req.delivery!,
            choice: 'merge',
            steps: [
              { kind: 'merge', state: 'done', into: 'dev' },
              { kind: 'cleanup', state: 'done' },
            ],
            cleanedAt: NOW,
          },
        }
      }
      if (method === 'sessions.queue') {
        throw Object.assign(new Error('Bot work sessions are read-only'), { code: 'restricted' })
      }
      return undefined
    })

    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    const input = await screen.findByPlaceholderText('Optional note or revision feedback…')
    fireEvent.change(input, { target: { value: 'keep release notes short' } })

    await act(async () => {
      screen.getByRole('button', { name: /Merge into dev/i }).click()
    })
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(/delivery action submitted.*note/i)
    })

    // Switch to Resolved tab, then back to Needs review.
    await act(async () => {
      screen.getByRole('button', { name: /Resolved/i }).click()
    })
    await act(async () => {
      screen.getByRole('button', { name: /Needs review/i }).click()
    })

    expect(screen.queryByRole('button', { name: /Merge into dev/i })).toBeNull()
    expect(calls.filter((c) => c.method === 'bots.deliveryAction')).toHaveLength(1)
  })
})
