import { describe, expect, it } from 'vitest'
import type { ThreadEntry, ThreadState } from '@shared/thread'
import { buildItems, signatureOf, withoutHidden } from './thread-items'
import { buildRailProfile, isGitCommand } from './timeline-rail'

function user(id: string): ThreadEntry {
  return { kind: 'user', id, content: [{ type: 'text', text: 'hi' }] }
}

function agent(id: string, markdown = 'ok'): ThreadEntry {
  return { kind: 'agent', id, markdown, attachments: [], streaming: false, at: 1_000 }
}

function tool(
  id: string,
  overrides: Partial<Extract<ThreadEntry, { kind: 'tool' }>> = {},
): ThreadEntry {
  return {
    kind: 'tool',
    id,
    title: 'Edit file',
    toolKind: 'edit',
    status: 'completed',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
    ...overrides,
  }
}

function git(id: string): ThreadEntry {
  return {
    kind: 'git',
    id,
    event: 'branch',
    branch: 'feat/demo',
  }
}

function turnEnd(id: string): ThreadEntry {
  return { kind: 'turn_end', id, stopReason: 'end_turn', durationMs: 1_200 }
}

function profileFor(entries: ThreadEntry[], live = false) {
  const state: ThreadState = {
    session: {} as ThreadState['session'],
    order: entries.map((e) => e.id),
    byId: Object.fromEntries(entries.map((e) => [e.id, e])),
  }
  const { order, signature } = withoutHidden(state.order, signatureOf(state))
  const items = buildItems(order, signature, live)
  return { items, profile: buildRailProfile(items, state.byId) }
}

describe('timeline rail profile', () => {
  it('leaves final agent replies unchained while streaming or settled', () => {
    const liveOnly = profileFor([user('u1'), agent('a1', 'Writing...')], true)
    expect(liveOnly.profile[1]!.chain).toBe(false)
    expect(liveOnly.profile[1]!.interim).toBe(false)

    const settled = profileFor([user('u1'), tool('t1'), agent('a1', 'Done'), turnEnd('e1')])
    const agentIdx = settled.items.findIndex((i) => i.type === 'entry' && i.id === 'a1')
    expect(settled.profile[agentIdx]!.chain).toBe(false)
    expect(settled.profile[agentIdx]!.interim).toBe(false)
    const runIdx = settled.items.findIndex((i) => i.type === 'run')
    expect(settled.profile[runIdx]!.chain).toBe(false)
    expect(settled.profile[runIdx]!.prevTone).toBeNull()
    expect(settled.profile[runIdx]!.nextTone).toBeNull()
  })

  it('keeps an isolated lone tool or folded run unchained until a neighbor connects', () => {
    const loneStep = profileFor([user('u1'), tool('t1')], true)
    const loneRun = loneStep.items.findIndex((i) => i.type === 'run')
    expect(loneStep.profile[loneRun]!.chain).toBe(false)

    const loneFolded = profileFor([user('u1'), tool('t1'), tool('t2'), agent('a1', 'Final')])
    const foldedIdx = loneFolded.items.findIndex((i) => i.type === 'run')
    expect(loneFolded.profile[foldedIdx]!.chain).toBe(false)

    // Once a trailing git event (or intermediate text + tool) arrives, both nodes link on the rail.
    const linked = profileFor([user('u1'), tool('t1'), git('g1')])
    const linkedRun = linked.items.findIndex((i) => i.type === 'run')
    const linkedGit = linked.items.findIndex((i) => i.type === 'entry' && i.id === 'g1')
    expect(linked.profile[linkedRun]).toMatchObject({
      chain: true,
      prevTone: null,
      nextTone: 'git',
    })
    expect(linked.profile[linkedGit]).toMatchObject({
      chain: true,
      gitEvent: true,
      prevTone: 'blue',
      nextTone: null,
    })
  })

  it('marks intermediate replies before trailing tools or git events and links tones', () => {
    const { items, profile } = profileFor([
      user('u1'),
      agent('a1', 'First check'),
      tool('t1', { status: 'failed', toolKind: 'execute', rawInput: 'pnpm test' }),
      tool('t2', { toolKind: 'edit' }),
      agent('a2', 'Mid note'),
      git('g1'),
      agent('a3', 'Final summary'),
      turnEnd('e1'),
    ])

    const a1 = items.findIndex((i) => i.type === 'entry' && i.id === 'a1')
    const run = items.findIndex((i) => i.type === 'run')
    const a2 = items.findIndex((i) => i.type === 'entry' && i.id === 'a2')
    const g1 = items.findIndex((i) => i.type === 'entry' && i.id === 'g1')
    const a3 = items.findIndex((i) => i.type === 'entry' && i.id === 'a3')

    expect(profile[a1]).toMatchObject({
      chain: true,
      interim: true,
      prevTone: null,
      nextTone: 'blue',
      headTone: 'neutral',
      tailTone: 'neutral',
    })
    expect(profile[run]).toMatchObject({
      chain: true,
      headTone: 'blue',
      tailTone: 'blue',
      runLastTone: 'blue',
      prevTone: 'neutral',
      nextTone: 'neutral',
    })
    expect(profile[a2]).toMatchObject({
      chain: true,
      interim: true,
      prevTone: 'blue',
      nextTone: 'git',
    })
    expect(profile[g1]).toMatchObject({
      chain: true,
      gitEvent: true,
      headTone: 'git',
      tailTone: 'git',
      prevTone: 'neutral',
      nextTone: null,
    })
    expect(profile[a3]).toMatchObject({
      chain: false,
      interim: false,
    })
  })

  it('tracks single failed runs as error and identifies mutating git shell steps', () => {
    const singleErr = profileFor([
      user('u1'),
      agent('a1', 'Trying'),
      tool('t1', { status: 'failed', toolKind: 'execute', rawInput: 'git push' }),
    ])
    const run = singleErr.items.findIndex((i) => i.type === 'run')
    const a1 = singleErr.items.findIndex((i) => i.type === 'entry' && i.id === 'a1')
    expect(singleErr.profile[a1]!.nextTone).toBe('error')
    expect(singleErr.profile[run]).toMatchObject({
      headTone: 'error',
      tailTone: 'error',
      runLastTone: null,
      prevTone: 'neutral',
    })

    expect(
      isGitCommand(tool('g', { toolKind: 'execute', rawInput: 'git checkout -b feat/new-branch' })),
    ).toBe(true)
    expect(isGitCommand(tool('r', { toolKind: 'execute', rawInput: 'git status' }))).toBe(false)
  })

  it('tracks permission entries with distinct head/tail tones when denied or failed after allow', () => {
    const allowedFailed = profileFor([
      user('u1'),
      agent('a1', 'Running command'),
      tool('p1', {
        toolKind: 'execute',
        status: 'failed',
        permissionResult: { optionId: 'opt-allow', kind: 'allow_once', name: 'Allow once' },
      }),
      tool('t2', { toolKind: 'read' }),
    ])
    const permIdx = allowedFailed.items.findIndex((i) => i.type === 'entry' && i.id === 'p1')
    const runIdx = allowedFailed.items.findIndex((i) => i.type === 'run')
    expect(allowedFailed.profile[permIdx]).toMatchObject({
      chain: true,
      permission: true,
      headTone: 'blue',
      tailTone: 'error',
      prevTone: 'neutral',
      nextTone: 'blue',
    })
    expect(allowedFailed.profile[runIdx]!.prevTone).toBe('error')

    const denied = profileFor([
      user('u1'),
      agent('a1', 'Requesting'),
      tool('p2', {
        toolKind: 'execute',
        status: 'completed',
        permissionResult: { optionId: 'opt-deny', kind: 'reject_once', name: 'Deny' },
      }),
    ])
    const deniedIdx = denied.items.findIndex((i) => i.type === 'entry' && i.id === 'p2')
    expect(denied.profile[deniedIdx]).toMatchObject({
      chain: true,
      permission: true,
      headTone: 'error',
      tailTone: 'error',
    })
  })
})
