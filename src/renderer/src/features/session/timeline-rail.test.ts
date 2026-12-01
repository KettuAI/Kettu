import { describe, expect, it } from 'vitest'
import type { ThreadEntry, ThreadState } from '@shared/thread'
import { buildItems, signatureOf, withoutHidden } from './thread-items'
import { buildRailProfile, diffRailTransitions, isGitCommand } from './timeline-rail'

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

function artifact(id: string): ThreadEntry {
  return {
    kind: 'artifact',
    id,
    artifactId: 'art_demo',
    title: 'Verification report',
    action: 'update',
    version: 5,
    writes: 1,
    after: null,
  }
}

function compaction(id: string): ThreadEntry {
  return {
    kind: 'compaction',
    id,
    status: 'completed',
    summary: 'Compacted earlier messages.',
  }
}

function notice(id: string): ThreadEntry {
  return {
    kind: 'notice',
    id,
    severity: 'info',
    title: 'Heads up',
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

  it('sequences upstream unchained->chained promotions ahead of newly arrived downstream items', () => {
    const step1 = profileFor([user('u1'), tool('t1', { status: 'failed' })], true)
    const baseChain = new Map(step1.items.map((item, i) => [item.key, step1.profile[i]!.chain]))
    expect(baseChain.get('run:t1')).toBe(false)

    // Two downstream nodes arrive together: lone tool promotes first, then mid text (1) and git (2).
    const step2 = profileFor(
      [user('u1'), tool('t1', { status: 'failed' }), agent('a1', 'Fixing'), git('g1')],
      true,
    )
    const d1 = diffRailTransitions(step2.items, step2.profile, baseChain, new Map(), new Set())
    expect(d1.started).toBe(true)
    expect(d1.nextActive.get('run:t1')).toEqual({ promote: true, follow: null })
    expect(d1.nextActive.get('a1')).toEqual({ promote: false, follow: 1 })
    expect(d1.nextActive.get('g1')).toEqual({ promote: false, follow: 2 })

    // Once the animation window clears, later arrivals appear immediately without waiting.
    const step3 = profileFor(
      [
        user('u1'),
        tool('t1', { status: 'failed' }),
        agent('a1', 'Fixing'),
        git('g1'),
        tool('t2', { toolKind: 'read' }),
      ],
      true,
    )
    const d2 = diffRailTransitions(step3.items, step3.profile, d1.nextChain, new Map(), new Set())
    expect(d2.started).toBe(false)
    expect(d2.nextActive.get('run:t2')).toBeUndefined()

    // Separate turn chains never bleed promotion delays into each other, while a newly arrived
    // trailing final reply in the same turn waits behind the newly linked work above it.
    const multiTurn1 = profileFor([user('u1'), agent('a1', 'Checking')], true)
    const multiBase = new Map(
      multiTurn1.items.map((item, i) => [item.key, multiTurn1.profile[i]!.chain]),
    )
    const multiTurn2 = profileFor(
      [
        user('u1'),
        agent('a1', 'Checking'),
        tool('t1'),
        agent('a_end', 'Done'),
        user('u2'),
        tool('t2'),
        git('g2'),
      ],
      true,
    )
    const d3 = diffRailTransitions(
      multiTurn2.items,
      multiTurn2.profile,
      multiBase,
      new Map(),
      new Set(),
    )
    expect(d3.nextActive.get('a1')).toEqual({ promote: true, follow: null })
    expect(d3.nextActive.get('run:t1')).toEqual({ promote: false, follow: 1 })
    expect(d3.nextActive.get('a_end')).toEqual({ promote: false, follow: 2 })
    expect(d3.nextActive.get('run:t2')).toBeUndefined()
    expect(d3.nextActive.get('g2')).toBeUndefined()
  })

  it('links mid-turn artifact and interactive cards with neutral solid dots without breaking the chain', () => {
    const linked = profileFor([
      user('u1'),
      tool('t1', { toolKind: 'execute', rawInput: 'python3 verify.py' }),
      tool('t2', { toolKind: 'execute', rawInput: 'mkdir -p .verify-tmp' }),
      artifact('art1'),
      tool('t3', { toolKind: 'execute', rawInput: 'pnpm typecheck' }),
      tool('t4', { toolKind: 'execute', rawInput: 'pnpm build' }),
      agent('a1', 'All checks passed'),
    ])
    const run1 = linked.items.findIndex((i) => i.type === 'run' && i.ids.includes('t1'))
    const artIdx = linked.items.findIndex((i) => i.type === 'entry' && i.id === 'art1')
    const run2 = linked.items.findIndex((i) => i.type === 'run' && i.ids.includes('t3'))
    const a1 = linked.items.findIndex((i) => i.type === 'entry' && i.id === 'a1')

    expect(linked.profile[run1]).toMatchObject({
      chain: true,
      prevTone: null,
      nextTone: 'neutral',
    })
    expect(linked.profile[artIdx]).toMatchObject({
      chain: true,
      card: true,
      headTone: 'neutral',
      tailTone: 'neutral',
      prevTone: 'blue',
      nextTone: 'blue',
    })
    expect(linked.profile[run2]).toMatchObject({
      chain: true,
      prevTone: 'neutral',
      nextTone: null,
    })
    expect(linked.profile[a1]).toMatchObject({ chain: false, interim: false })

    // Agent text before an artifact card promotes to interim, while a lone artifact stays unchained.
    const textThenCard = profileFor([user('u1'), agent('a1', 'Updating report'), artifact('art1')])
    expect(textThenCard.profile[1]).toMatchObject({
      chain: true,
      interim: true,
      nextTone: 'neutral',
    })
    expect(textThenCard.profile[2]).toMatchObject({
      chain: true,
      card: true,
      prevTone: 'neutral',
      nextTone: null,
    })

    const loneCard = profileFor([user('u1'), artifact('art1'), agent('a1', 'Done')])
    expect(loneCard.profile[1]).toMatchObject({
      chain: false,
      card: true,
      prevTone: null,
      nextTone: null,
    })

    // Answered question cards (char 'r' with result.questions) link as neutral cards, not PermissionEntry.
    const answeredQ = profileFor([
      user('u1'),
      tool('t1'),
      tool('q1', {
        permissionResult: {
          optionId: 'opt-1',
          kind: 'allow_once',
          name: 'Yes',
          questions: [{ question: 'Proceed?', answered: true, answer: 'Yes' }],
        },
      }),
    ])
    const qIdx = answeredQ.items.findIndex((i) => i.type === 'entry' && i.id === 'q1')
    expect(answeredQ.profile[qIdx]).toMatchObject({
      chain: true,
      card: true,
      permission: false,
      headTone: 'neutral',
      tailTone: 'neutral',
      prevTone: 'blue',
    })

    // Compaction and notice entries remain section dividers and still break the rail.
    const broken = profileFor([
      user('u1'),
      tool('t1'),
      compaction('c1'),
      tool('t2'),
      notice('n1'),
      tool('t3'),
    ])
    const r1 = broken.items.findIndex((i) => i.type === 'run' && i.ids.includes('t1'))
    const r2 = broken.items.findIndex((i) => i.type === 'run' && i.ids.includes('t2'))
    const r3 = broken.items.findIndex((i) => i.type === 'run' && i.ids.includes('t3'))
    expect(broken.profile[r1]!.chain).toBe(false)
    expect(broken.profile[r2]!.chain).toBe(false)
    expect(broken.profile[r3]!.chain).toBe(false)
  })
})
