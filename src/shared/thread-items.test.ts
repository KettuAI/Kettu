import { describe, expect, it } from 'vitest'
import { linkSshExecs, sshExecChar } from './ssh-exec-link'
import {
  isStepInfoNotice,
  type SshExecEntry,
  type SshExecNodeOutcome,
  type ThreadEntry,
  type ToolEntry,
} from './thread'
import {
  buildItems,
  findItemForEntry,
  gapSplitIndex,
  replyKeys,
  withoutHidden,
} from './thread-items'

describe('isStepInfoNotice', () => {
  it('matches plain agent/extension info notices and excludes warnings, errors, and Kettu notices', () => {
    const extInfo: ThreadEntry = {
      kind: 'notice',
      id: 'n-info',
      severity: 'info',
      title: 'RTK: git status -> rtk git status',
    }
    const extWarning: ThreadEntry = {
      kind: 'notice',
      id: 'n-warn',
      severity: 'warning',
      title: 'Extension warning',
    }
    const extError: ThreadEntry = {
      kind: 'notice',
      id: 'n-err',
      severity: 'error',
      title: 'Extension error',
    }
    const kettuAnchored: ThreadEntry = {
      kind: 'notice',
      id: 'n-kettu',
      severity: 'info',
      title: 'Handoff brief',
      after: null,
    }
    const kettuCausal: ThreadEntry = {
      kind: 'notice',
      id: 'n-cause',
      severity: 'info',
      title: 'Reports paused',
      cause: 'reports_paused',
    }

    expect(isStepInfoNotice(extInfo)).toBe(true)
    expect(isStepInfoNotice(extWarning)).toBe(false)
    expect(isStepInfoNotice(extError)).toBe(false)
    expect(isStepInfoNotice(kettuAnchored)).toBe(false)
    expect(isStepInfoNotice(kettuCausal)).toBe(false)
  })
})

describe('buildItems info notice grouping (#4559)', () => {
  it('folds turn-execution info notices into the adjacent tool run in default mode and into turn_steps when autoCollapseAfterTurn is enabled', () => {
    // user -> thought -> rtk info -> bash -> rtk info -> bash -> final reply -> turn_end
    const order = ['u1', 'h1', 'i1', 't1', 'i2', 't2', 'a1', 'e1']
    const sig = 'uhititae'

    const defaultItems = buildItems(order, sig, false, false)
    expect(defaultItems).toMatchObject([
      { type: 'entry', id: 'u1', char: 'u' },
      { type: 'run', ids: ['h1', 'i1', 't1', 'i2', 't2'], signature: 'hitit' },
      { type: 'entry', id: 'a1', char: 'a' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1', 't2'] },
    ])
    expect(findItemForEntry(defaultItems, 'i1')).toBe(1)

    const collapsedItems = buildItems(order, sig, false, true)
    expect(collapsedItems).toMatchObject([
      { type: 'entry', id: 'u1', char: 'u' },
      {
        type: 'turn_steps',
        ids: ['h1', 'i1', 't1', 'i2', 't2'],
        items: [{ type: 'run', ids: ['h1', 'i1', 't1', 'i2', 't2'], signature: 'hitit' }],
      },
      { type: 'entry', id: 'a1', char: 'a' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1', 't2'] },
    ])
    expect(findItemForEntry(collapsedItems, 'i2')).toBe(1)
  })

  it('folds leading or trailing info notices adjacent to a tool call, including before the first bash call', () => {
    const leading = buildItems(['u1', 'i1', 't1', 'a1', 'e1'], 'uitae', false, false)
    expect(leading).toMatchObject([
      { type: 'entry', id: 'u1' },
      { type: 'run', ids: ['i1', 't1'], signature: 'it' },
      { type: 'entry', id: 'a1' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1'] },
    ])

    const trailing = buildItems(['u1', 't1', 'i1', 'a1', 'e1'], 'utiae', false, true)
    expect(trailing).toMatchObject([
      { type: 'entry', id: 'u1' },
      { type: 'turn_steps', ids: ['t1', 'i1'] },
      { type: 'entry', id: 'a1' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1'] },
    ])

    // Info notice between an answered permission card and final answer collapses with turn steps.
    const afterPerm = buildItems(['u1', 'r1', 'i1', 'a1', 'e1'], 'uriae', false, true)
    expect(afterPerm).toMatchObject([
      { type: 'entry', id: 'u1' },
      {
        type: 'turn_steps',
        ids: ['r1', 'i1'],
        items: [
          { type: 'entry', id: 'r1', char: 'r' },
          { type: 'entry', id: 'i1', char: 'i' },
        ],
      },
      { type: 'entry', id: 'a1' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['r1'] },
    ])
  })

  it('keeps warning/error notices, standalone info notices, and post-reply info notices at top level', () => {
    // Warning/error notices use char 'o' and stay top-level in both modes.
    const withWarn = buildItems(['u1', 't1', 'w1', 't2', 'a1', 'e1'], 'utotae', false, true)
    expect(withWarn).toMatchObject([
      { type: 'entry', id: 'u1' },
      { type: 'turn_steps', ids: ['t1'] },
      { type: 'entry', id: 'w1', char: 'o' },
      { type: 'turn_steps', ids: ['t2'] },
      { type: 'entry', id: 'a1' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1', 't2'] },
    ])

    // Standalone info notice with no turn work stays top-level.
    const standalone = buildItems(['u1', 'i1', 'a1', 'e1'], 'uiae', false, true)
    expect(standalone).toMatchObject([
      { type: 'entry', id: 'u1' },
      { type: 'entry', id: 'i1', char: 'i' },
      { type: 'entry', id: 'a1' },
      { type: 'reply', agentIds: ['a1'] },
    ])

    // Info notice emitted after the final reply stays top-level.
    const afterAnswer = buildItems(['u1', 't1', 'a1', 'i1', 'e1'], 'utaie', false, true)
    expect(afterAnswer).toMatchObject([
      { type: 'entry', id: 'u1' },
      { type: 'turn_steps', ids: ['t1'] },
      { type: 'entry', id: 'a1' },
      { type: 'entry', id: 'i1', char: 'i' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1'] },
    ])
  })

  it('strips dismissed notices (char d) in withoutHidden so no blank thread item remains', () => {
    const filtered = withoutHidden(['u1', 'f1', 't1', 'a1', 'e1'], 'udtae')
    expect(filtered).toEqual({
      order: ['u1', 't1', 'a1', 'e1'],
      signature: 'utae',
    })
    const items = buildItems(filtered.order, filtered.signature, false, false)
    expect(items).toMatchObject([
      { type: 'entry', id: 'u1', char: 'u' },
      { type: 'run', ids: ['t1'], signature: 't' },
      { type: 'entry', id: 'a1', char: 'a' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1'] },
    ])
  })

  it('splits items at a history gap without merging runs, replies, or hidden anchor entries across it', () => {
    // Prefix ends with a tool call (t1), followed by a hidden plan (p0) at the tail boundary and another tool (t2).
    const rawOrder = ['u1', 'a1', 't1', 'p0', 't2', 'a2', 'e2']
    const rawSig = 'uatntae'
    const filtered = withoutHidden(rawOrder, rawSig)
    const gapIndex = gapSplitIndex(rawOrder, rawSig, 'p0')
    expect(gapIndex).toBe(3)

    const items = buildItems(filtered.order, filtered.signature, false, false, gapIndex)
    expect(items).toMatchObject([
      { type: 'entry', id: 'u1', char: 'u' },
      { type: 'entry', id: 'a1', char: 'a' },
      { type: 'run', ids: ['t1'], signature: 't' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1'], latest: false },
      { type: 'history_gap', key: 'history-gap' },
      { type: 'run', ids: ['t2'], signature: 't' },
      { type: 'entry', id: 'a2', char: 'a' },
      { type: 'reply', agentIds: ['a2'], toolIds: ['t2'], latest: true },
    ])

    const keys = replyKeys(items)
    const gapPos = items.findIndex((item) => item.type === 'history_gap')
    expect(keys[gapPos]).toBeNull()
    expect(keys[gapPos - 1]).toBe('reply:u1')
    expect(keys[gapPos + 1]).toBe('reply:t2')
    expect(gapSplitIndex(rawOrder, rawSig, 'u1')).toBeNull()
    expect(gapSplitIndex(rawOrder, rawSig, 'missing')).toBeNull()
  })
})

describe('SSH commands (#9295)', () => {
  type NodeStatus = SshExecNodeOutcome['status']

  const user = (id: string): ThreadEntry => ({ kind: 'user', id, content: [], at: 1 })
  const call = (id: string, command: string, changes: Partial<ToolEntry> = {}): ToolEntry => ({
    kind: 'tool',
    id,
    toolKind: 'other',
    title: 'mcp__kettu__ssh_exec',
    status: 'completed',
    rawInput: JSON.stringify({ servers: ['web-1'], command }),
    locations: [],
    content: [],
    permission: null,
    permissionResult: null,
    ...changes,
  })
  const exec = (
    id: string,
    command: string,
    nodes: Record<string, NodeStatus> = { 'web-1': 'ok' },
    changes: Partial<SshExecEntry> = {},
  ): SshExecEntry => ({
    kind: 'ssh_exec',
    id,
    targets: Object.keys(nodes).map((alias) => ({
      id: `id-${alias}`,
      alias,
      endpoint: `${alias}.example`,
      tier: 'standard',
    })),
    command,
    hasProduction: false,
    highRiskMatches: [],
    defaultCanary: false,
    canaryTargetAlias: 'web-1',
    fullAccessOverride: false,
    expiresAt: null,
    phase: 'settled',
    outcome: {
      kind: 'done',
      durationMs: 5,
      nodes: Object.entries(nodes).map(([alias, status]) => ({
        serverId: `id-${alias}`,
        alias,
        status,
        exitCode: status === 'ok' ? 0 : 1,
        durationMs: 5,
      })),
    },
    after: null,
    ...changes,
  })
  const agent = (id: string): ThreadEntry => ({
    kind: 'agent',
    id,
    markdown: 'Next.',
    attachments: [],
    streaming: false,
  })
  const thought = (id: string): ThreadEntry => ({
    kind: 'thought',
    id,
    markdown: 'Hm.',
    streaming: false,
  })
  const BASE: Partial<Record<ThreadEntry['kind'], string>> = {
    user: 'u',
    agent: 'a',
    thought: 'h',
    tool: 't',
  }

  /** What a thread draws after its messages: each run by its steps, and entries on their own. */
  function rows(entries: ThreadEntry[], collapse = false): string[] {
    const order = entries.map((entry) => entry.id)
    const byId = Object.fromEntries(entries.map((entry) => [entry.id, entry]))
    const links = linkSshExecs(order, byId)
    const signature = entries
      .map((entry) => sshExecChar(entry, byId, links) ?? BASE[entry.kind] ?? 'o')
      .join('')
    const shown = withoutHidden(order, signature)
    return buildItems(shown.order, shown.signature, false, collapse).flatMap((item) => {
      if (item.type === 'run') return [`${item.signature}:${item.ids.join('+')}`]
      if (item.type === 'turn_steps') return [`steps:${item.ids.join('+')}`]
      return item.type === 'entry' && item.char !== 'u' ? [`${item.char}:${item.id}`] : []
    })
  }

  it('shows a success on its call and folds the ones in a row, thoughts included', () => {
    expect(rows([user('u'), call('t1', 'ls'), exec('e1', 'ls')])).toEqual(['k:t1'])
    expect(
      rows([
        user('u'),
        call('t1', 'ls'),
        exec('e1', 'ls'),
        thought('h1'),
        call('t2', 'ls'),
        exec('e2', 'ls'),
        call('t3', 'pwd'),
        call('t4', 'id'),
        exec('e4', 'id'),
        exec('e3', 'pwd'),
        thought('h2'),
      ]),
    ).toEqual(['khkkk:t1+h1+t2+t3+t4', 'h:h2'])
  })

  it('starts another run after words, other tools and a new turn', () => {
    const read = call('r', '', { title: 'Read a.ts', toolKind: 'read' })
    expect(
      rows([
        user('u'),
        call('t1', 'a'),
        exec('e1', 'a'),
        agent('a1'),
        call('t2', 'b'),
        exec('e2', 'b'),
        read,
        call('t3', 'c'),
        exec('e3', 'c'),
        user('u2'),
        call('t4', 'd'),
        exec('e4', 'd'),
      ]),
    ).toEqual(['k:t1', 'a:a1', 'k:t2', 't:r', 'k:t3', 'k:t4'])
  })

  it('keeps failed, running and waiting commands apart, also in a folded turn', () => {
    const entries = [
      user('u'),
      call('t1', 'a'),
      exec('e1', 'a'),
      call('t2', 'b', { status: 'failed' }),
      exec('e2', 'b', { 'web-1': 'failed' }),
      call('t3', 'c'),
      exec('e3', 'c'),
      call('t4', 'd', { status: 'failed' }),
      call('t5', 'e'),
      exec('e5', 'e'),
      agent('a1'),
    ]
    expect(rows(entries)).toEqual(['k:t1', 'K:t2', 'k:t3', 'K:t4', 'k:t5', 'a:a1'])
    expect(rows(entries, true)).toEqual([
      'steps:t1',
      'K:t2',
      'steps:t3',
      'K:t4',
      'steps:t5',
      'a:a1',
    ])

    const open = (phase: SshExecEntry['phase'], nodes?: Record<string, NodeStatus>) =>
      rows([
        user('u'),
        call('t1', 'a'),
        exec('e1', 'a'),
        call('t2', 'b', { status: 'in_progress' }),
        exec('e2', 'b', nodes, { phase, outcome: null }),
      ])
    expect(open('rolling')).toEqual(['k:t1', 'K:t2'])
    expect(open('rolling', { 'web-1': 'ok', 'web-2': 'ok' })).toEqual(['k:t1', 'K:t2', 'o:e2'])
    expect(open('pending_exec')).toEqual(['k:t1', 'K:t2', 'o:e2'])
  })

  it('counts a command as failed when any of its servers failed', () => {
    const on = (nodes: Record<string, NodeStatus>) =>
      rows([user('u'), call('t', 'a'), exec('e', 'a', nodes)])
    expect(on({ 'web-1': 'ok', 'web-2': 'ok' })).toEqual(['k:t'])
    expect(on({ 'web-1': 'ok', 'web-2': 'failed' })).toEqual(['K:t'])
    expect(on({ 'web-1': 'ok', 'web-2': 'timeout', 'web-3': 'skipped' })).toEqual(['K:t'])
  })

  it('links the calls of every harness, and keeps an outcome that has no call', () => {
    const args = { servers: ['web-1'], command: 'ls' }
    const calls: Partial<ToolEntry>[] = [
      { title: 'kettu: ssh_exec' },
      { title: 'kettu：ssh_exec' },
      { title: 'kettu_ssh_exec', rawInput: 'ls' },
      { title: 'Run mcp_kettu_ssh_exec' },
      { title: 'ssh_exec' },
      {
        title: 'mcp__kettu__call_kettu_tool',
        rawInput: JSON.stringify({ tool: 'ssh_exec', arguments: args }),
      },
      {
        title: 'Run call_mcp_tool',
        rawInput: JSON.stringify({ ServerName: 'kettu', ToolName: 'ssh_exec', Arguments: args }),
      },
      { title: 'kettu.ssh_exec', rawInput: 'await tools.kettu.ssh_exec(args)' },
      { rawInput: undefined },
    ]
    for (const changes of calls) {
      const stored = [
        user('u'),
        call('t', 'ls', changes),
        exec('e', 'ls', undefined, { after: 't' }),
      ]
      expect(rows(stored), changes.title).toEqual(['k:t'])
    }
    expect(rows([user('u'), exec('e', 'ls')])).toEqual(['o:e'])
    expect(rows([user('u'), call('t', 'pwd'), exec('e', 'ls', undefined, { after: 't' })])).toEqual(
      ['t:t', 'o:e'],
    )
  })

  it('links the same command on several servers by its server', () => {
    const on = (id: string, server: string) =>
      call(id, 'ls', { rawInput: JSON.stringify({ servers: [server], command: 'ls' }) })
    const entries = [
      on('t1', 'web-1'),
      on('t2', 'web-2'),
      exec('e1', 'ls', { 'web-1': 'failed' }),
      exec('e2', 'ls', { 'web-2': 'ok' }),
    ]
    expect(rows([user('u'), ...entries])).toEqual(['K:t1', 'k:t2'])
  })
})

describe('rounds that background work sets off (#10219)', () => {
  it('keeps the reply before the round break out of folded steps and hides legacy background-ended dividers', () => {
    for (const signature of ['utabtae', 'utaebtae', 'utaetae']) {
      const order = [...signature].map((char, i) => `${char}${i}`)
      const lastAgent = order[signature.lastIndexOf('a')]!
      const items = buildItems(order, signature, false, true)
      expect(items.map((item) => (item.type === 'entry' ? item.id : item.type))).toEqual([
        'u0',
        'turn_steps',
        'a2',
        'reply',
        'turn_steps',
        lastAgent,
        'reply',
      ])
      const replies = items.flatMap((item) => (item.type === 'reply' ? [item.agentIds] : []))
      expect(replies).toEqual([['a2'], [lastAgent]])
    }
  })

  it('carries tools from earlier rounds in the same user turn onto the final reply footer', () => {
    // Round 1 edits files and reports waiting on background work; round 2 verifies and finishes.
    const items = buildItems(
      ['u0', 't1', 'a2', 'e3', 'b4', 't5', 'a6', 'e7'],
      'utaebtae',
      false,
      true,
    )
    const replies = items.filter(
      (item): item is Extract<typeof item, { type: 'reply' }> => item.type === 'reply',
    )
    expect(replies).toMatchObject([
      { agentIds: ['a2'], toolIds: [] },
      { agentIds: ['a6'], toolIds: ['t1', 't5'] },
    ])

    // While the post-background round is still running, the earlier reply keeps its tools.
    const whileRunning = buildItems(['u0', 't1', 'a2', 'e3', 'b4', 't5'], 'utaebt', true, true)
    const runningReplies = whileRunning.filter(
      (item): item is Extract<typeof item, { type: 'reply' }> => item.type === 'reply',
    )
    expect(runningReplies).toMatchObject([{ agentIds: ['a2'], toolIds: ['t1'] }])

    // Round 1 had edits with no prose before background work ended; round 2 inherits those edits.
    const noInterimReply = buildItems(['u0', 't1', 'e2', 'b3', 't4', 'a5', 'e6'], 'utebtae', false)
    const finalReplies = noInterimReply.filter(
      (item): item is Extract<typeof item, { type: 'reply' }> => item.type === 'reply',
    )
    expect(finalReplies).toMatchObject([{ agentIds: ['a5'], toolIds: ['t1', 't4'] }])

    // A new real user message resets accumulated tools for the next turn.
    const twoTurns = buildItems(
      ['u0', 't1', 'a2', 'e3', 'b4', 't5', 'a6', 'e7', 'u8', 't9', 'a10', 'e11'],
      'utaebtaeutae',
      false,
    )
    const twoTurnReplies = twoTurns.filter(
      (item): item is Extract<typeof item, { type: 'reply' }> => item.type === 'reply',
    )
    expect(twoTurnReplies).toMatchObject([
      { agentIds: ['a2'], toolIds: [] },
      { agentIds: ['a6'], toolIds: ['t1', 't5'] },
      { agentIds: ['a10'], toolIds: ['t9'] },
    ])
  })
})

describe('finished replies before steered messages', () => {
  const names = (signature: string, live = false) => {
    const order = [...signature].map((char, i) => `${char}${i}`)
    const items = buildItems(order, signature, live, true)
    return {
      items,
      kinds: items.map((item) => (item.type === 'entry' ? item.id : item.type)),
    }
  }

  it('keeps a completed reply visible when the user steers a follow-up before turn end', () => {
    const { items, kinds } = names('uhashthae')
    expect(kinds).toEqual(['u0', 'turn_steps', 'a2', 's3', 'turn_steps', 'a7', 'reply'])
    expect(items[1]).toMatchObject({ type: 'turn_steps', ids: ['h1'] })
    expect(items[4]).toMatchObject({ type: 'turn_steps', ids: ['h4', 't5', 'h6'] })

    const multi = names('uhashta' + 'shtae')
    expect(multi.kinds).toEqual([
      'u0',
      'turn_steps',
      'a2',
      's3',
      'turn_steps',
      'a6',
      's7',
      'turn_steps',
      'a10',
      'reply',
    ])

    // While the turn is still running, nothing folds early and no reply footer appears yet.
    const running = names('uhasht', true)
    expect(running.kinds).toEqual(['u0', 'run', 'a2', 's3', 'run', 'status'])
  })

  it('keeps a completed reply visible when a sub-session report steers into the turn', () => {
    const afterReply = names('utastae')
    expect(afterReply.kinds).toEqual(['u0', 'turn_steps', 'a2', 's3', 'turn_steps', 'a5', 'reply'])

    // When a steered report arrived before the reply finished, a mid-turn turn_end divides it.
    const withRoundBreak = names('utsaetae')
    expect(withRoundBreak.kinds).toEqual([
      'u0',
      'turn_steps',
      's2',
      'a3',
      'reply',
      'turn_steps',
      'a6',
      'reply',
    ])
  })

  it('still folds ordinary intermediate commentary before work, with or without a steer', () => {
    const plain = names('uhatae')
    expect(plain.kinds).toEqual(['u0', 'turn_steps', 'a4', 'reply'])
    expect(plain.items[1]).toMatchObject({ type: 'turn_steps', ids: ['h1', 'a2', 't3'] })

    const steeredAfterWork = names('uhatstae')
    expect(steeredAfterWork.kinds).toEqual(['u0', 'turn_steps', 's4', 'turn_steps', 'a6', 'reply'])
    expect(steeredAfterWork.items[1]).toMatchObject({
      type: 'turn_steps',
      ids: ['h1', 'a2', 't3'],
    })

    // Commentary before tool folds while the finished reply after the tool stays visible above s.
    const commentaryThenReply = names('uhatastae')
    expect(commentaryThenReply.kinds).toEqual([
      'u0',
      'turn_steps',
      'a4',
      's5',
      'turn_steps',
      'a7',
      'reply',
    ])
    expect(commentaryThenReply.items[1]).toMatchObject({
      type: 'turn_steps',
      ids: ['h1', 'a2', 't3'],
    })

    // Info notices keep their pre-answer vs post-answer rule inside the pre-steer segment too.
    expect(names('utaistae').kinds).toEqual([
      'u0',
      'turn_steps',
      'a2',
      'i3',
      's4',
      'turn_steps',
      'a6',
      'reply',
    ])
    expect(names('utiastae').kinds).toEqual([
      'u0',
      'turn_steps',
      'a3',
      's4',
      'turn_steps',
      'a6',
      'reply',
    ])

    // If the turn ends on work with no answer after work in any segment, keep its only text.
    const noAnswerAnywhere = names('uhatste')
    expect(noAnswerAnywhere.kinds).toEqual([
      'u0',
      'turn_steps',
      'a2',
      'turn_steps',
      's4',
      'turn_steps',
      'reply',
    ])
  })

  it('keeps pre-steer partial reply text out of turn_steps even when a trailing thought precedes the steer (#13477)', () => {
    const partialThenSteer = names('uastae')
    expect(partialThenSteer.kinds).toEqual(['u0', 'a1', 's2', 'turn_steps', 'a4', 'reply'])
    expect(partialThenSteer.items[3]).toMatchObject({ type: 'turn_steps', ids: ['t3'] })

    const trailingThought = names('uahstae')
    expect(trailingThought.kinds).toEqual([
      'u0',
      'a1',
      'turn_steps',
      's3',
      'turn_steps',
      'a5',
      'reply',
    ])
    expect(trailingThought.items[2]).toMatchObject({ type: 'turn_steps', ids: ['h2'] })
    expect(trailingThought.items[4]).toMatchObject({ type: 'turn_steps', ids: ['t4'] })

    const thoughtTextThought = names('uhahstae')
    expect(thoughtTextThought.kinds).toEqual([
      'u0',
      'turn_steps',
      'a2',
      'turn_steps',
      's4',
      'turn_steps',
      'a6',
      'reply',
    ])
    expect(thoughtTextThought.items[1]).toMatchObject({ type: 'turn_steps', ids: ['h1'] })
    expect(thoughtTextThought.items[3]).toMatchObject({ type: 'turn_steps', ids: ['h3'] })

    // Commentary before an earlier tool still folds, while the later partial reply before a
    // trailing thought and steer stays visible in the main stream.
    const commentaryThenPartialAndThought = names('uhatahstae')
    expect(commentaryThenPartialAndThought.kinds).toEqual([
      'u0',
      'turn_steps',
      'a4',
      'turn_steps',
      's6',
      'turn_steps',
      'a8',
      'reply',
    ])
    expect(commentaryThenPartialAndThought.items[1]).toMatchObject({
      type: 'turn_steps',
      ids: ['h1', 'a2', 't3'],
    })
    expect(commentaryThenPartialAndThought.items[3]).toMatchObject({
      type: 'turn_steps',
      ids: ['h5'],
    })
  })
})

describe('workflow cards (#14724)', () => {
  const rows = (order: string[], signature: string, live: boolean) =>
    buildItems(order, signature, live, false).map((item) =>
      item.type === 'entry' ? item.id : item.type,
    )

  it('shows the card after what its agent says, while it still writes as once it ended', () => {
    expect(rows(['u1', 'f1', 'a1'], 'ufa', true).slice(0, 3)).toEqual(['u1', 'a1', 'f1'])
    const items = buildItems(['u1', 'a1', 'f1', 'a2', 'e1'], 'uafae', false, false)
    expect(items.slice(0, 4)).toMatchObject([
      { id: 'u1' },
      { id: 'a1' },
      { id: 'a2' },
      { id: 'f1', char: 'f' },
    ])
    expect(findItemForEntry(items, 'f1')).toBe(3)
  })

  it('keeps the card above what the user writes next', () => {
    const order = ['u1', 'f1', 'a1', 'e1', 'u2', 'a2', 'e2']
    expect(rows(order, 'ufaeuae', false).filter((id) => /^[uaf]/.test(id))).toEqual([
      'u1',
      'a1',
      'f1',
      'u2',
      'a2',
    ])
  })
})
