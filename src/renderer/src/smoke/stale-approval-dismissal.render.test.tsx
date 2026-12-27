import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { ThreadEntry } from '@shared/thread'
import {
  dismissStaleRequest,
  resetInboxRequestsStore,
  useInboxRequests,
  useInboxRequestsStore,
} from '@renderer/features/inbox/use-requests'
import { useSessionsStore } from '@renderer/stores/sessions'

afterEach(() => {
  resetInboxRequestsStore()
  useSessionsStore.setState({ byId: {} })
})

function makeSummary(over: Partial<SessionSummary>): SessionSummary {
  return {
    id: 'main-1',
    agentId: 'codex',
    projectPath: '/repo/app',
    title: 'Bot Main',
    status: 'ready',
    permissionCount: 1,
    directPermissionCount: 1,
    createdAt: 1,
    updatedAt: 2,
    archivedAt: null,
    origin: 'bot_main',
    bot: { botId: 'bot-1', role: 'main' },
    ...over,
  } as unknown as SessionSummary
}

function makeEscalatedEntry(id: string, workSessionId: string): ThreadEntry {
  return {
    kind: 'bot_work_request',
    id,
    after: 0,
    botId: 'bot-1',
    workSessionId,
    workHostId: null,
    workSessionTitle: 'Work task',
    workAgentId: 'codex',
    toolTitle: 'Edit file',
    toolKind: 'edit',
    locations: [],
    permission: {
      requestId: `perm-${id}`,
      options: [
        { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
      ],
    },
  } as unknown as ThreadEntry
}

describe('stale Bot work approval dismissal (#12665)', () => {
  it('immediately removes a stale entry from the inbox bucket when dismissed on not_found', () => {
    const main = makeSummary({ id: 'main-1', permissionCount: 1, directPermissionCount: 1 })
    const entryA = makeEscalatedEntry('entry-a', 'work-a')
    const entryB = makeEscalatedEntry('entry-b', 'work-b')
    useSessionsStore.setState({ byId: { 'main-1': main } })
    useInboxRequestsStore.getState().setBucket('main-1', {
      signature: '1:local:0:1',
      entries: [entryA, entryB],
      askedAt: { 'entry-a': 10, 'entry-b': 20 },
      suggestions: [],
      loaded: true,
      error: null,
    })

    dismissStaleRequest('main-1', 'entry-a')
    expect(useInboxRequestsStore.getState().bySession['main-1']?.entries.map((e) => e.id)).toEqual([
      'entry-b',
    ])

    // When the owning session is archived or has zero pending count, the whole bucket clears.
    useSessionsStore.setState({
      byId: { 'main-1': makeSummary({ id: 'main-1', archivedAt: 100, permissionCount: 0 }) },
    })
    dismissStaleRequest('main-1', 'entry-b')
    expect(useInboxRequestsStore.getState().bySession['main-1']).toBeUndefined()
  })

  it('filters out bot_work_request entries whose target work session is already archived', () => {
    const main = makeSummary({ id: 'main-1', permissionCount: 1, directPermissionCount: 1 })
    const archivedWork = makeSummary({
      id: 'work-archived',
      origin: 'bot_work',
      permissionCount: 0,
      directPermissionCount: 0,
      archivedAt: 500,
    })
    const liveWork = makeSummary({
      id: 'work-live',
      origin: 'bot_work',
      permissionCount: 1,
      directPermissionCount: 0,
      archivedAt: null,
    })
    useSessionsStore.setState({
      byId: {
        'main-1': main,
        'work-archived': archivedWork,
        'work-live': liveWork,
      },
    })
    useInboxRequestsStore.getState().setBucket('main-1', {
      signature: '1:local:0:1',
      entries: [
        makeEscalatedEntry('entry-stale', 'work-archived'),
        makeEscalatedEntry('entry-live', 'work-live'),
      ],
      askedAt: { 'entry-stale': 10, 'entry-live': 20 },
      suggestions: [],
      loaded: true,
      error: null,
    })

    const { result } = renderHook(() => useInboxRequests('en'))
    expect(result.current.map((item) => item.key)).toEqual(['main-1:entry-live'])
  })
})
