import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentOptions, SessionSummary } from '@shared/agent-host'
import type { AgentId, ConfigOption } from '@shared/thread'

const hostMock = vi.fn()
const hostAtMock = vi.fn()

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
  hostAt: (...args: unknown[]) => hostAtMock(...args),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/stores/agents', () => ({
  agentsOn: () => ({ byId: {} }),
  useAgentsStore: { getState: () => ({ byId: {}, hosts: {} }) },
}))

import {
  clearPicks,
  optionsOn,
  picksOf,
  preparedFor,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import { chooseWhere, useWorktreeChoice, worktreeRequest } from '@renderer/stores/worktree-choice'
import {
  discardPrepared,
  prepareFor,
  preparedRemoved,
  receivePrepared,
  sessionStarted,
  setOption,
  settleOptions,
} from './prepared'
import { startValues } from './start-options'

const select = (
  id: string,
  category: ConfigOption['category'],
  value: string,
  values: string[],
): ConfigOption => ({
  id,
  name: id,
  category,
  type: 'select',
  value,
  choices: values.map((v) => ({ value: v, name: v })),
})

const claudeConfig = (mode = 'default', custom = 'off'): ConfigOption[] => [
  select('model', 'model', 'sonnet', ['sonnet', 'opus']),
  select('mode', 'mode', mode, ['default', 'acceptEdits', 'plan', 'bypassPermissions']),
  select('sandbox_net', 'other', custom, ['off', 'on']),
]

const codexConfig = (mode = 'workspace-write'): ConfigOption[] => [
  select('model', 'model', 'gpt-5', ['gpt-5']),
  select('mode', 'mode', mode, ['read-only', 'workspace-write', 'danger-full-access']),
]

function preparedSummary(
  id: string,
  agentId: AgentId,
  projectPath: string,
  config: ConfigOption[],
  openedAt = 1,
): SessionSummary {
  return {
    id,
    agentId,
    projectPath,
    title: null,
    status: 'ready',
    createdAt: openedAt,
    updatedAt: openedAt,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    archivedAt: null,
    pinned: false,
    unread: false,
    description: null,
    branch: null,
    prepared: {
      config,
      commands: [],
      notices: [],
      openedAt,
    },
  } as unknown as SessionSummary
}

function createOptionsFor(hostId: string | null, agentId: AgentId) {
  const state = useAgentOptionsStore.getState()
  const entry = optionsOn(state, hostId)[agentId]
  const prepared = preparedFor(state, hostId, agentId)?.summary?.prepared?.config
  return startValues(entry, picksOf(state, hostId, agentId), { startMode: true, prepared })
}

function seedOptions(entries: Partial<Record<AgentId, AgentOptions>>) {
  useAgentOptionsStore.setState({
    byId: entries,
    loaded: true,
    hosts: {},
    error: null,
    picks: {},
    prepared: null,
    firstReads: {},
  })
}

describe('prepared session options across worktree switches and lifecycle', () => {
  const repo = '/tmp/project-repo'

  beforeEach(() => {
    hostMock.mockReset()
    hostAtMock.mockReset()
    useWorktreeChoice.setState({ where: {}, base: {}, slug: null, template: {}, templateError: {} })
    seedOptions({
      'claude-code': {
        agentId: 'claude-code',
        config: claudeConfig('default'),
        levels: {},
        remembered: {},
        startMode: 'acceptEdits',
        observedAt: 0,
      },
      codex: {
        agentId: 'codex',
        config: codexConfig('workspace-write'),
        levels: {},
        remembered: {},
        observedAt: 0,
      },
    })
  })

  it('preserves full access mode when selected before switching location to a new worktree', async () => {
    const initial = preparedSummary('prep-1', 'claude-code', repo, claudeConfig('acceptEdits'))
    hostMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.prepare') return initial
      if (method === 'sessions.setConfigOption') {
        const updated = preparedSummary(
          'prep-1',
          'claude-code',
          repo,
          claudeConfig(String(params.value)),
        )
        receivePrepared(updated, null)
        return undefined
      }
      if (method === 'sessions.discard') return undefined
      return undefined
    })

    prepareFor({ hostId: null, agentId: 'claude-code', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-1'),
    )

    // Pick Full access on Local, settle it onto the prepared session (which clears picks.mode).
    setOption(null, 'claude-code', 'mode', 'bypassPermissions')
    await settleOptions(null, 'claude-code')
    expect(picksOf(useAgentOptionsStore.getState(), null, 'claude-code')?.mode).toBeUndefined()

    // Switch location to New worktree and compute the create options.
    chooseWhere(repo, 'worktree')
    expect(worktreeRequest(repo, 'main')).toEqual({ base: 'main' })
    expect(createOptionsFor(null, 'claude-code')).toEqual({ mode: 'bypassPermissions' })
  })

  it('preserves full access mode when switching to a new worktree before picking mode', async () => {
    const initial = preparedSummary('prep-1', 'claude-code', repo, claudeConfig('acceptEdits'))
    hostMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.prepare') return initial
      if (method === 'sessions.setConfigOption') {
        const updated = preparedSummary(
          'prep-1',
          'claude-code',
          repo,
          claudeConfig(String(params.value)),
        )
        receivePrepared(updated, null)
        return undefined
      }
      if (method === 'sessions.discard') return undefined
      return undefined
    })

    chooseWhere(repo, 'worktree')
    prepareFor({ hostId: null, agentId: 'claude-code', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-1'),
    )

    setOption(null, 'claude-code', 'mode', 'bypassPermissions')
    await settleOptions(null, 'claude-code')
    expect(createOptionsFor(null, 'claude-code')).toEqual({ mode: 'bypassPermissions' })
  })

  it('gives unsettled in-flight picks precedence over the prepared session config', async () => {
    const initial = preparedSummary(
      'prep-1',
      'claude-code',
      repo,
      claudeConfig('bypassPermissions', 'on'),
    )
    let releaseSet: () => void = () => {}
    hostMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.prepare') return initial
      if (method === 'sessions.setConfigOption') {
        await new Promise<void>((resolve) => {
          releaseSet = resolve
        })
        return undefined
      }
      return undefined
    })

    prepareFor({ hostId: null, agentId: 'claude-code', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-1'),
    )

    setOption(null, 'claude-code', 'mode', 'plan')
    // While setConfigOption is still in flight, the unsettled pick takes priority over prepared.
    expect(createOptionsFor(null, 'claude-code')).toEqual({
      mode: 'plan',
      sandbox_net: 'on',
    })

    releaseSet()
    await settleOptions(null, 'claude-code')
  })

  it('does not leak one agent prepared config into another agent when switching agents', async () => {
    const claudePrep = preparedSummary(
      'prep-claude',
      'claude-code',
      repo,
      claudeConfig('bypassPermissions', 'on'),
    )
    const codexPrep = preparedSummary('prep-codex', 'codex', repo, codexConfig('workspace-write'))
    hostMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.prepare') {
        return params.agentId === 'codex' ? codexPrep : claudePrep
      }
      if (method === 'sessions.discard') return undefined
      return undefined
    })

    prepareFor({ hostId: null, agentId: 'claude-code', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-claude'),
    )

    // Before Codex prepares, Claude's prepared session must not affect Codex's options.
    expect(createOptionsFor(null, 'codex')).toEqual({})

    prepareFor({ hostId: null, agentId: 'codex', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-codex'),
    )
    expect(createOptionsFor(null, 'codex')).toEqual({ mode: 'workspace-write' })
  })

  it('discards an unadopted prepared session after start without leaking mode to the next session', async () => {
    const first = preparedSummary('prep-1', 'claude-code', repo, claudeConfig('acceptEdits'))
    const second = preparedSummary('prep-2', 'claude-code', repo, claudeConfig('acceptEdits'), 2)
    let prepareCount = 0
    const prepareCalls: Record<string, unknown>[] = []
    const discardCalls: string[] = []
    hostMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.prepare') {
        prepareCalls.push(params)
        prepareCount += 1
        return prepareCount === 1 ? first : second
      }
      if (method === 'sessions.setConfigOption') {
        receivePrepared(
          preparedSummary('prep-1', 'claude-code', repo, claudeConfig(String(params.value))),
          null,
        )
        return undefined
      }
      if (method === 'sessions.discard') {
        discardCalls.push(String(params.sessionId))
        return undefined
      }
      return undefined
    })

    prepareFor({ hostId: null, agentId: 'claude-code', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-1'),
    )

    setOption(null, 'claude-code', 'mode', 'bypassPermissions')
    await settleOptions(null, 'claude-code')
    expect(createOptionsFor(null, 'claude-code')).toEqual({ mode: 'bypassPermissions' })

    // A worktree session started with a brand-new id (not adopting prep-1).
    sessionStarted(null, 'claude-code', 'worktree-session-1')
    clearPicks(null, 'claude-code')

    expect(useAgentOptionsStore.getState().prepared).toBeNull()
    expect(discardCalls).toEqual(['prep-1'])
    // The corresponding session.removed event must not copy the old mode into picks.
    expect(preparedRemoved('prep-1')).toBe(true)
    expect(picksOf(useAgentOptionsStore.getState(), null, 'claude-code')).toBeUndefined()

    // The next New session prepares fresh with no leaked mode pick and uses default startMode.
    prepareFor({ hostId: null, agentId: 'claude-code', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-2'),
    )
    expect(prepareCalls[1]?.options).toBeUndefined()
    expect(createOptionsFor(null, 'claude-code')).toEqual({ mode: 'acceptEdits' })
  })

  it('does not discard an adopted prepared session and discards an in-flight prepare after start', async () => {
    const adopted = preparedSummary('prep-adopted', 'claude-code', repo, claudeConfig('default'))
    const discardCalls: string[] = []
    hostMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.prepare') return adopted
      if (method === 'sessions.discard') {
        discardCalls.push(String(params.sessionId))
        return undefined
      }
      return undefined
    })

    prepareFor({ hostId: null, agentId: 'claude-code', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-adopted'),
    )

    sessionStarted(null, 'claude-code', 'prep-adopted')
    expect(useAgentOptionsStore.getState().prepared).toBeNull()
    expect(discardCalls).toEqual([])

    // Now simulate a worktree start completing while a fresh prepare with a mode pick is in flight.
    let resolveInFlight: (summary: SessionSummary) => void = () => {}
    hostMock.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.prepare') {
        return new Promise<SessionSummary>((resolve) => {
          resolveInFlight = resolve
        })
      }
      if (method === 'sessions.discard') {
        discardCalls.push(String(params.sessionId))
        return Promise.resolve(undefined)
      }
      return Promise.resolve(undefined)
    })

    setOption(null, 'claude-code', 'mode', 'bypassPermissions')
    prepareFor({ hostId: null, agentId: 'claude-code', projectPath: repo, parentId: null })
    sessionStarted(null, 'claude-code', 'worktree-session-2')
    clearPicks(null, 'claude-code')

    resolveInFlight(
      preparedSummary('prep-late', 'claude-code', repo, claudeConfig('bypassPermissions'), 3),
    )
    await vi.waitFor(() => expect(discardCalls).toEqual(['prep-late']))
    expect(useAgentOptionsStore.getState().prepared).toBeNull()
    expect(picksOf(useAgentOptionsStore.getState(), null, 'claude-code')).toBeUndefined()
  })

  it('drops previous draft mode picks when switching between top-level and sub-session prepare targets', async () => {
    const topPrep = preparedSummary('prep-top', 'claude-code', repo, claudeConfig('acceptEdits'))
    const subPrep = {
      ...preparedSummary('prep-sub', 'claude-code', repo, claudeConfig('bypassPermissions'), 2),
      parentId: 'parent-1',
    } as SessionSummary
    const topAgain = preparedSummary(
      'prep-top-2',
      'claude-code',
      repo,
      claudeConfig('acceptEdits'),
      3,
    )
    const prepareCalls: Record<string, unknown>[] = []

    hostMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.prepare') {
        prepareCalls.push(params)
        if (params.parentId === 'parent-1') return subPrep
        return prepareCalls.length === 1 ? topPrep : topAgain
      }
      if (method === 'sessions.discard') return undefined
      return undefined
    })

    // Start on a top-level draft whose prepared mode is acceptEdits.
    prepareFor({ hostId: null, agentId: 'claude-code', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-top'),
    )

    // Enter a sub-session for parent-1: must NOT copy the top-level acceptEdits mode into picks
    // so the host inherits parent-1's permission mode cleanly.
    prepareFor({ hostId: null, agentId: 'claude-code', projectPath: repo, parentId: 'parent-1' })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-sub'),
    )
    expect(prepareCalls[1]?.parentId).toBe('parent-1')
    expect((prepareCalls[1]?.options as Record<string, unknown> | undefined)?.mode).toBeUndefined()

    // Leave back to a top-level draft: must NOT copy the sub-session's inherited Full access mode.
    prepareFor({ hostId: null, agentId: 'claude-code', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-top-2'),
    )
    expect(prepareCalls[2]?.parentId).toBeUndefined()
    expect((prepareCalls[2]?.options as Record<string, unknown> | undefined)?.mode).toBeUndefined()
  })

  it('flushes picks made while preparing strictly one by one in model -> thought_level -> mode order', async () => {
    const agyConfig = (model = 'gemini', thought = 'medium', mode = 'default'): ConfigOption[] => [
      select('model', 'model', model, ['gemini', 'claude']),
      select('thought_level', 'thought_level', thought, ['low', 'medium', 'high']),
      select('mode', 'mode', mode, ['default', 'auto', 'dangerously-skip-permissions']),
    ]
    seedOptions({
      antigravity: {
        agentId: 'antigravity',
        config: agyConfig('gemini', 'medium', 'default'),
        levels: {
          gemini: select('thought_level', 'thought_level', 'medium', ['low', 'medium', 'high']),
          claude: select('thought_level', 'thought_level', 'medium', ['low', 'medium', 'high']),
        },
        remembered: { thought_level: 'medium' },
        observedAt: 0,
      },
    })

    let resolvePrepare!: (summary: SessionSummary) => void
    const setOrder: string[] = []
    const resolvers: Array<() => void> = []
    let activeSets = 0
    let maxConcurrentSets = 0

    hostMock.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.prepare') {
        return new Promise<SessionSummary>((resolve) => {
          resolvePrepare = resolve
        })
      }
      if (method === 'sessions.setConfigOption') {
        setOrder.push(`${String(params.optionId)}=${String(params.value)}`)
        activeSets += 1
        maxConcurrentSets = Math.max(maxConcurrentSets, activeSets)
        return new Promise<void>((resolve) => {
          resolvers.push(() => {
            activeSets -= 1
            resolve()
          })
        })
      }
      return Promise.resolve(undefined)
    })

    prepareFor({ hostId: null, agentId: 'antigravity', projectPath: repo, parentId: null })
    // Pick in reverse dependency order while sessions.prepare is still in flight.
    setOption(null, 'antigravity', 'mode', 'dangerously-skip-permissions')
    setOption(null, 'antigravity', 'thought_level', 'high')
    setOption(null, 'antigravity', 'model', 'claude')

    resolvePrepare(
      preparedSummary('prep-agy', 'antigravity', repo, agyConfig('gemini', 'medium', 'default')),
    )

    // First only model=claude may be dispatched; thought_level and mode must wait in the queue.
    await vi.waitFor(() => expect(setOrder).toEqual(['model=claude']))
    let settled = false
    const waiting = settleOptions(null, 'antigravity').then(() => {
      settled = true
    })

    resolvers.shift()!()
    await vi.waitFor(() => expect(setOrder).toEqual(['model=claude', 'thought_level=high']))
    expect(settled).toBe(false)

    resolvers.shift()!()
    await vi.waitFor(() =>
      expect(setOrder).toEqual([
        'model=claude',
        'thought_level=high',
        'mode=dangerously-skip-permissions',
      ]),
    )
    expect(settled).toBe(false)

    resolvers.shift()!()
    await waiting
    expect(settled).toBe(true)
    expect(maxConcurrentSets).toBe(1)
    expect(picksOf(useAgentOptionsStore.getState(), null, 'antigravity')).toEqual({})
  })

  it('flushes buffered picks in dependency order when receivePrepared recovers after a failed prepare', async () => {
    const agyConfig: ConfigOption[] = [
      select('model', 'model', 'gemini', ['gemini', 'claude']),
      select('thought_level', 'thought_level', 'medium', ['low', 'medium', 'high']),
      select('mode', 'mode', 'default', ['default', 'auto', 'dangerously-skip-permissions']),
    ]
    seedOptions({
      antigravity: {
        agentId: 'antigravity',
        config: agyConfig,
        levels: {},
        remembered: { thought_level: 'medium' },
        observedAt: 0,
      },
    })

    const setOrder: string[] = []
    let releaseFirst: (() => void) | null = null
    let inFlight = 0
    let maxInFlight = 0
    hostMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.prepare') throw new Error('sign in required')
      if (method === 'sessions.setConfigOption') {
        setOrder.push(`${String(params.optionId)}=${String(params.value)}`)
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        if (params.optionId === 'thought_level') {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
        }
        inFlight -= 1
      }
      return undefined
    })

    prepareFor({ hostId: null, agentId: 'antigravity', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.error).toBe('sign in required'),
    )

    // User picks mode before thought_level while waiting for sign-in recovery.
    setOption(null, 'antigravity', 'mode', 'dangerously-skip-permissions')
    setOption(null, 'antigravity', 'thought_level', 'high')

    receivePrepared(preparedSummary('prep-recovered', 'antigravity', repo, agyConfig), null)
    await vi.waitFor(() => expect(releaseFirst).not.toBeNull())
    expect(setOrder).toEqual(['thought_level=high'])

    releaseFirst!()
    await settleOptions(null, 'antigravity')
    expect(setOrder).toEqual(['thought_level=high', 'mode=dangerously-skip-permissions'])
    expect(maxInFlight).toBe(1)
  })

  it('serializes carryEffortPicks and supersedes queued options while recovering from failures', async () => {
    const agyConfig: ConfigOption[] = [
      select('model', 'model', 'gemini', ['gemini', 'claude']),
      select('thought_level', 'thought_level', 'high', ['low', 'medium', 'high']),
      select('mode', 'mode', 'default', ['default', 'auto', 'dangerously-skip-permissions']),
    ]
    seedOptions({
      antigravity: {
        agentId: 'antigravity',
        config: agyConfig,
        levels: {
          gemini: select('thought_level', 'thought_level', 'high', ['low', 'medium', 'high']),
          claude: select('thought_level', 'thought_level', 'medium', ['low', 'medium']),
        },
        remembered: {},
        observedAt: 0,
      },
    })

    const calls: string[] = []
    let releaseFirst: (() => void) | null = null
    hostMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.prepare') {
        return preparedSummary('prep-1', 'antigravity', repo, agyConfig)
      }
      if (method === 'sessions.setConfigOption') {
        const label = `${String(params.optionId)}=${String(params.value)}`
        calls.push(label)
        if (label === 'model=claude') {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
          throw new Error('model temporarily unavailable')
        }
      }
      return undefined
    })

    prepareFor({ hostId: null, agentId: 'antigravity', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-1'),
    )

    // Pre-populate a thought_level pick of high before switching to a model whose max is medium.
    useAgentOptionsStore.setState((s) => ({
      picks: { ...s.picks, '\0antigravity': { thought_level: 'high' } },
    }))
    setOption(null, 'antigravity', 'model', 'claude')
    // While model=claude is in flight, queue mode=full then supersede it with mode=auto.
    setOption(null, 'antigravity', 'mode', 'dangerously-skip-permissions')
    setOption(null, 'antigravity', 'mode', 'auto')

    await vi.waitFor(() => expect(releaseFirst).not.toBeNull())
    expect(calls).toEqual(['model=claude'])

    releaseFirst!()
    // The failed model pick is reported, while carried effort and final mode still run in order
    // (skipping the superseded mode=dangerously-skip-permissions).
    await expect(settleOptions(null, 'antigravity')).rejects.toThrow(
      /model temporarily unavailable/,
    )
    expect(calls).toEqual(['model=claude', 'thought_level=medium', 'mode=auto'])
  })

  it('drops queued stale option updates and ignores late rejections after discarding or switching agents', async () => {
    const agyConfig: ConfigOption[] = [
      select('model', 'model', 'gemini', ['gemini']),
      select('thought_level', 'thought_level', 'medium', ['low', 'medium', 'high']),
      select('mode', 'mode', 'default', ['default', 'auto', 'dangerously-skip-permissions']),
    ]
    seedOptions({
      antigravity: {
        agentId: 'antigravity',
        config: agyConfig,
        levels: {},
        remembered: {},
        observedAt: 0,
      },
      codex: {
        agentId: 'codex',
        config: codexConfig('workspace-write'),
        levels: {},
        remembered: {},
        observedAt: 0,
      },
    })

    const sent: Array<{ sessionId: string; optionId: string; value: unknown }> = []
    let rejectInFlight: ((err: Error) => void) | null = null
    hostMock.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.prepare') {
        return Promise.resolve(
          params.agentId === 'codex'
            ? preparedSummary('prep-codex', 'codex', repo, codexConfig('workspace-write'), 2)
            : preparedSummary('prep-agy-1', 'antigravity', repo, agyConfig, 1),
        )
      }
      if (method === 'sessions.setConfigOption') {
        sent.push({
          sessionId: String(params.sessionId),
          optionId: String(params.optionId),
          value: params.value,
        })
        if (params.sessionId === 'prep-agy-1' && params.optionId === 'thought_level') {
          return new Promise<void>((_, reject) => {
            rejectInFlight = reject
          })
        }
        return Promise.resolve(undefined)
      }
      return Promise.resolve(undefined)
    })

    prepareFor({ hostId: null, agentId: 'antigravity', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-agy-1'),
    )

    // Queue two options on prep-agy-1; the first stays in flight while the second waits.
    setOption(null, 'antigravity', 'thought_level', 'high')
    setOption(null, 'antigravity', 'mode', 'dangerously-skip-permissions')
    await vi.waitFor(() => expect(rejectInFlight).not.toBeNull())
    expect(sent).toEqual([{ sessionId: 'prep-agy-1', optionId: 'thought_level', value: 'high' }])

    // Discard and switch to codex before prep-agy-1's first RPC settles.
    discardPrepared()
    prepareFor({ hostId: null, agentId: 'codex', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-codex'),
    )

    // Late rejection from the old prepared session must neither send the queued mode update nor
    // poison picks or refused errors for antigravity's next prepared session.
    rejectInFlight!(new Error('session discarded'))
    await settleOptions(null, 'antigravity')
    expect(sent).toEqual([{ sessionId: 'prep-agy-1', optionId: 'thought_level', value: 'high' }])
    expect(picksOf(useAgentOptionsStore.getState(), null, 'antigravity')).toMatchObject({
      thought_level: 'high',
      mode: 'dangerously-skip-permissions',
    })
  })

  it('ignores an already-adopted sessions.prepare response without storing or discarding the live session (#3736)', async () => {
    const discardCalls: string[] = []
    let resolvePrepare!: (summary: SessionSummary) => void
    hostMock.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.prepare') {
        return new Promise<SessionSummary>((resolve) => {
          resolvePrepare = resolve
        })
      }
      if (method === 'sessions.discard') {
        discardCalls.push(String(params.sessionId))
        return Promise.resolve(undefined)
      }
      return Promise.resolve(undefined)
    })

    prepareFor({ hostId: null, agentId: 'claude-code', projectPath: repo, parentId: null })
    await vi.waitFor(() => expect(resolvePrepare).toBeDefined())

    // Simulate sessions.create adopting the in-flight prepared session before sessions.prepare resolves:
    // the resolved summary no longer has `prepared` metadata.
    const adopted: SessionSummary = {
      ...preparedSummary('live-adopted-1', 'claude-code', repo, claudeConfig('default')),
      prepared: undefined,
    }
    resolvePrepare(adopted)
    await Promise.resolve()
    await Promise.resolve()

    expect(useAgentOptionsStore.getState().prepared?.summary ?? null).toBeNull()
    expect(discardCalls).toEqual([])
  })

  it('在预热会话切到无 thought_level 的模型并同步配置后，不因失效的 thought_level 拒绝阻断 settleOptions', async () => {
    const modelOpt: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-neon',
      choices: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      ],
    }
    const levelOpt: ConfigOption = {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    }
    const orchConfig: ConfigOption[] = [{ ...modelOpt, value: 'gemini-pro-orchestrator-neon' }]
    let rejectThought!: (err: Error) => void

    hostMock.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === 'sessions.prepare') {
        return Promise.resolve(
          preparedSummary('prep-agy-orch', 'antigravity', repo, [modelOpt, levelOpt], 1),
        )
      }
      if (method === 'sessions.setConfigOption') {
        if (params.optionId === 'thought_level') {
          return new Promise<void>((_, reject) => {
            rejectThought = reject
          })
        }
        return Promise.resolve(undefined)
      }
      return Promise.resolve(undefined)
    })

    prepareFor({ hostId: null, agentId: 'antigravity', projectPath: repo, parentId: null })
    await vi.waitFor(() =>
      expect(useAgentOptionsStore.getState().prepared?.summary?.id).toBe('prep-agy-orch'),
    )

    // 先触发一个在途的 thought_level 修改，随后预热会话切到 Orchestrator 并同步为不含 thought_level 的配置。
    setOption(null, 'antigravity', 'thought_level', 'medium')
    await vi.waitFor(() => expect(rejectThought).toBeDefined())
    receivePrepared(preparedSummary('prep-agy-orch', 'antigravity', repo, orchConfig, 1), null)
    rejectThought(new Error('No config option thought_level'))

    await expect(settleOptions(null, 'antigravity')).resolves.toBeUndefined()
  })
})
