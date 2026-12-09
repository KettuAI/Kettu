import type { TFunction } from 'i18next'
import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { SwarmMember, SwarmPost, SwarmSnapshot } from '@shared/swarm'
import type { SessionView, SlashCommand, ThreadEntry, ThreadState, ToolEntry } from '@shared/thread'
import {
  buildCoordinatorActionDraft,
  buildSwarmGraph,
  filterSwarmPosts,
  findFirstUnreadSeq,
  findSwarmReceiptAnchor,
  formatSwarmPostTime,
  groupSwarmMembers,
  isMultiAgentSlashCommand,
  isSwarmBoardCommand,
  isSwarmToolEntry,
  parsePostRichBlocks,
  prioritizeSlashCommands,
  resolveMemberSessionId,
  resolveSwarmBadgeSummary,
  resolveSwarmCoordinatorSessionId,
  resolveSwarmWorkerBarMode,
  type SwarmReplicaLike,
} from '@renderer/features/swarm/swarm-model'
import { agyLabel, isQuietSwarmTool } from '@renderer/features/session/entries/agy-tools'
import { buildDockEntries } from '@renderer/features/session/live-dock-model'
import { signatureOf } from '@renderer/features/session/thread-items'
import { builtinCommands } from '@renderer/features/session/composer/builtin-commands'
import { orderSlashMatches } from '@renderer/features/session/composer/slash'

function makeSummary(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    agentId: 'antigravity',
    projectPath: '/repo/demo',
    scratch: false,
    title: overrides.id,
    createdAt: 1,
    updatedAt: 1,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    ...overrides,
  }
}

function makeSessionView(overrides: Partial<SessionView> & { id: string }): SessionView {
  return {
    agentId: 'antigravity',
    projectPath: '/repo/demo',
    acpSessionId: null,
    status: 'ready',
    title: overrides.id,
    config: [],
    commands: [],
    usage: null,
    error: null,
    turnStartedAt: null,
    turnStartUsed: null,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin: 'user',
    subagent: null,
    routine: null,
    queue: [],
    queuePaused: false,
    ...overrides,
  }
}

function makeMember(overrides: Partial<SwarmMember> & { name: string }): SwarmMember {
  return {
    conversationId: `conv-${overrides.name}`,
    role: 'worker',
    state: 'working',
    model: 'Gemini 4 Neon',
    workspaceMode: 'share',
    channels: ['general'],
    lastReadSeq: 0,
    lastPostSeq: 0,
    ...overrides,
  }
}

function makePost(overrides: Partial<SwarmPost> & { seq: number; agent: string }): SwarmPost {
  return {
    text: 'hello',
    time: '2026-12-08T10:00:00Z',
    kind: 'normal',
    channel: 'general',
    mentions: [],
    refs: [],
    ...overrides,
  }
}

function makeSnapshot(overrides: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
  const members: SwarmMember[] = [
    makeMember({
      name: 'coordinator',
      role: 'coordinator',
      state: 'working',
      workspaceMode: 'inherit',
      lastPostSeq: 1,
    }),
    makeMember({
      name: 'auditor',
      role: 'worker',
      state: 'working',
      workspaceMode: 'share',
      lastPostSeq: 2,
    }),
    makeMember({
      name: 'tester',
      role: 'verifier',
      state: 'waiting',
      workspaceMode: 'branch',
      lastPostSeq: 3,
    }),
    makeMember({
      name: 'old-worker',
      role: 'worker',
      state: 'killed',
      workspaceMode: 'share',
      lastPostSeq: 0,
    }),
  ]
  const posts: SwarmPost[] = [
    makePost({
      seq: 1,
      agent: 'coordinator',
      kind: 'brief',
      channel: 'general',
      text: '@auditor @tester 请协同推进任务 #1',
      mentions: ['auditor', 'tester'],
      refs: [1],
    }),
    makePost({
      seq: 2,
      agent: 'auditor',
      kind: 'normal',
      channel: 'backend',
      text: '@coordinator 正在审查 API，引用 #1',
      mentions: ['coordinator'],
      refs: [1],
    }),
    makePost({
      seq: 3,
      agent: 'tester',
      kind: 'done',
      channel: 'general',
      text: '@all [done] 单测全绿，基于 #2 验证完成',
      mentions: ['all'],
      refs: [2],
    }),
  ]
  return {
    swarmId: 'swarm-1',
    title: '认证重构 Swarm',
    status: 'active',
    createdAt: '2026-12-08T09:00:00Z',
    source: 'disk',
    members,
    posts,
    channels: ['general', 'backend'],
    overview: {
      goal: '完成认证模块重构与测试',
      doneCount: 1,
      totalCount: 2,
      streams: [],
    },
    ...overrides,
  }
}

function makeToolEntry(overrides: Partial<ToolEntry> & { id: string; title: string }): ToolEntry {
  return {
    kind: 'tool',
    toolKind: 'other',
    status: 'completed',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
    ...overrides,
  }
}

describe('Swarm 跨 Worker 溯源与成员映射', () => {
  it('可从主会话、直属 Worker、嵌套子会话溯源至根 Coordinator 并防止环路', () => {
    const badge = {
      title: '测试团队',
      activeCount: 2,
      totalCount: 3,
      postCount: 5,
      waitingApprovalCount: 0,
    }
    const coordSummary = makeSummary({ id: 'coord', swarm: badge })
    const workerSummary = makeSummary({ id: 'w1', origin: 'subagent', parentId: 'coord' })
    const nestedSummary = makeSummary({ id: 'w1-helper', origin: 'subagent', parentId: 'w1' })
    const plainSummary = makeSummary({ id: 'plain' })
    const loopA = makeSummary({ id: 'loop-a', parentId: 'loop-b' })
    const loopB = makeSummary({ id: 'loop-b', parentId: 'loop-a' })

    const sessionsById = {
      coord: coordSummary,
      w1: workerSummary,
      'w1-helper': nestedSummary,
      plain: plainSummary,
      'loop-a': loopA,
      'loop-b': loopB,
    }
    const replicas: Record<string, SwarmReplicaLike> = {
      w1: {
        state: {
          session: makeSessionView({
            id: 'w1',
            title: 'auditor',
            parentId: 'coord',
            origin: 'subagent',
            subagent: {
              description: 'auditor worker',
              canCancel: true,
              stateKnown: true,
              stopReason: null,
              swarmMember: {
                coordinatorSessionId: 'coord',
                name: 'auditor',
                role: 'worker',
                model: 'Gemini 4 Neon',
                workspaceMode: 'share',
                directPromptable: true,
                killed: false,
              },
            },
          }),
        },
      },
    }

    expect(resolveSwarmCoordinatorSessionId('coord', sessionsById, replicas)).toBe('coord')
    expect(resolveSwarmCoordinatorSessionId('w1', sessionsById, replicas)).toBe('coord')
    expect(resolveSwarmCoordinatorSessionId('w1-helper', sessionsById, replicas)).toBe('coord')
    expect(resolveSwarmCoordinatorSessionId('plain', sessionsById, replicas)).toBeNull()
    expect(resolveSwarmCoordinatorSessionId('loop-a', sessionsById, replicas)).toBeNull()
    expect(resolveSwarmBadgeSummary('w1-helper', sessionsById, replicas)).toEqual(badge)
    expect(resolveSwarmBadgeSummary('plain', sessionsById, replicas)).toBeNull()
  })

  it('支持按角色、显式 sessionId、acpSessionId 与子代理标题解析成员会话', () => {
    const sessionsById = {
      coord: makeSummary({ id: 'coord' }),
      s1: makeSummary({ id: 's1', origin: 'subagent', parentId: 'coord', acpSessionId: 'conv-a' }),
      s2: makeSummary({ id: 's2', origin: 'subagent', parentId: 'coord', title: '@tester' }),
    }
    expect(
      resolveMemberSessionId(
        makeMember({ name: 'coordinator', role: 'coordinator' }),
        'coord',
        sessionsById,
      ),
    ).toBe('coord')
    expect(
      resolveMemberSessionId(
        makeMember({ name: 'auditor', sessionId: 's1' }),
        'coord',
        sessionsById,
      ),
    ).toBe('s1')
    expect(
      resolveMemberSessionId(
        makeMember({ name: 'auditor', conversationId: 'conv-a' }),
        'coord',
        sessionsById,
      ),
    ).toBe('s1')
    expect(
      resolveMemberSessionId(
        makeMember({ name: 'tester', conversationId: 'unknown' }),
        'coord',
        sessionsById,
      ),
    ).toBe('s2')
    expect(
      resolveMemberSessionId(
        makeMember({ name: 'ghost', conversationId: 'none' }),
        'coord',
        sessionsById,
      ),
    ).toBeNull()
  })
})

describe('Swarm 动态流筛选、未读分界线与富文本解析', () => {
  it('按频道、成员（作者或 @mention）与关键词/#seq 精确筛选帖子', () => {
    const posts = makeSnapshot().posts
    expect(
      filterSwarmPosts(posts, { channel: 'backend', member: null, search: '' }).map((p) => p.seq),
    ).toEqual([2])
    expect(
      filterSwarmPosts(posts, { channel: 'all', member: 'auditor', search: '' }).map((p) => p.seq),
    ).toEqual([1, 2])
    expect(
      filterSwarmPosts(posts, { channel: 'all', member: null, search: '#3' }).map((p) => p.seq),
    ).toEqual([3])
    expect(
      filterSwarmPosts(posts, { channel: 'all', member: null, search: '单测' }).map((p) => p.seq),
    ).toEqual([3])
  })

  it('仅在存在已读与未读交界时返回首条未读 seq', () => {
    const posts = makeSnapshot().posts
    expect(findFirstUnreadSeq(posts, 0)).toBeNull()
    expect(findFirstUnreadSeq(posts, 3)).toBeNull()
    expect(findFirstUnreadSeq(posts, 2)).toBe(3)
    expect(findFirstUnreadSeq([posts[2]!], 1)).toBeNull()
  })

  it('将围栏代码块与行内 @mention、#seq、[done]/[stall]、行内代码安全切片且不误伤邮箱', () => {
    const blocks = parsePostRichBlocks(
      '联系 user@example.com 忽略，@auditor 请看 #12 与 `pnpm test` [done]\n```ts\nconst x = 1\n```\n[stall] 阻塞项',
    )
    expect(blocks).toHaveLength(3)
    expect(blocks[0]?.type).toBe('prose')
    if (blocks[0]?.type === 'prose') {
      expect(blocks[0].tokens).toContainEqual({
        type: 'mention',
        target: 'auditor',
        raw: '@auditor',
      })
      expect(blocks[0].tokens).toContainEqual({ type: 'ref', seq: 12, raw: '#12' })
      expect(blocks[0].tokens).toContainEqual({ type: 'code', text: 'pnpm test' })
      expect(blocks[0].tokens).toContainEqual({ type: 'tag', kind: 'done', raw: '[done]' })
      expect(
        blocks[0].tokens.some((tok) => tok.type === 'mention' && tok.target === 'example'),
      ).toBe(false)
    }
    expect(blocks[1]).toEqual({ type: 'code', language: 'ts', content: 'const x = 1' })
    expect(blocks[2]).toEqual({
      type: 'prose',
      tokens: [
        { type: 'tag', kind: 'stall', raw: '[stall]' },
        { type: 'text', text: ' 阻塞项' },
      ],
    })
  })

  it('格式化 ISO 或短时间字符串为紧凑 HH:MM', () => {
    expect(formatSwarmPostTime('11:42:08')).toBe('11:42')
    expect(formatSwarmPostTime('刚刚')).toBe('刚刚')
    expect(formatSwarmPostTime('2026-12-08T09:05:00Z')).toMatch(/^\d{2}:\d{2}$/)
  })
})

describe('Swarm 成员分组、协作图与安全路由草稿', () => {
  it('将成员正确归入协调者/活跃中/待命中/已移除四组并支持搜索', () => {
    const members = makeSnapshot().members
    const all = groupSwarmMembers(members, '')
    expect(all.coordinator.map((m) => m.name)).toEqual(['coordinator'])
    expect(all.working.map((m) => m.name)).toEqual(['auditor'])
    expect(all.standby.map((m) => m.name)).toEqual(['tester'])
    expect(all.killed.map((m) => m.name)).toEqual(['old-worker'])

    const filtered = groupSwarmMembers(members, 'verifier')
    expect(filtered.standby.map((m) => m.name)).toEqual(['tester'])
    expect(filtered.working).toEqual([])
  })

  it('构建 @mention 有向协作图，排除 @all 并支持时间轴回放与节点聚焦', () => {
    const snapshot = makeSnapshot()
    const full = buildSwarmGraph(snapshot, 3, null)
    // old-worker 未发言且已 killed，不占图谱节点；存活成员 3 个。
    expect(full.nodes.map((n) => n.name)).toEqual(['coordinator', 'auditor', 'tester'])
    expect(full.edges.map((e) => `${e.key}:${e.count}`).sort()).toEqual([
      'auditor->coordinator:1',
      'coordinator->auditor:1',
      'coordinator->tester:1',
    ])

    // 时间轴停在 #1 时不包含 #2 的回指边。
    const step1 = buildSwarmGraph(snapshot, 1, null)
    expect(step1.effectiveSeq).toBe(1)
    expect(step1.currentPost?.seq).toBe(1)
    expect(step1.edges.some((e) => e.key === 'auditor->coordinator')).toBe(false)

    // 聚焦 tester 时，coordinator->auditor 边置灰，coordinator->tester 保持高亮。
    const focused = buildSwarmGraph(snapshot, 3, 'tester')
    expect(focused.edges.find((e) => e.key === 'coordinator->auditor')?.dimmed).toBe(true)
    expect(focused.edges.find((e) => e.key === 'coordinator->tester')?.dimmed).toBe(false)
  })

  it('安全路由草稿在中英双语下均提示通过原生工具执行而非直接写盘', () => {
    const zhSwitch = buildCoordinatorActionDraft('switch-model', 'auditor', 'Gemini 4', 'zh-CN')
    expect(zhSwitch).toContain('@auditor')
    expect(zhSwitch).toContain('Gemini 4')

    const enKill = buildCoordinatorActionDraft('kill', 'auditor', null, 'en')
    expect(enKill).toContain('@auditor')
    expect(enKill).toContain('swarm(action="kill")')
  })
})

describe('D2 Swarm 工具语义化、静默归并与收据卡锚点', () => {
  it('将 swarm(title/add/model/kill/status/models)、post_message、read_board、swarm_wait 语义化', () => {
    const title = agyLabel({
      title: 'Run swarm',
      rawInput: JSON.stringify({ action: 'title', title: 'Auth Refactor' }),
    })
    expect(title?.target).toBe('Auth Refactor')

    const add = agyLabel({
      title: 'Run swarm',
      rawInput: JSON.stringify({
        action: 'add',
        name: 'auditor',
        model: 'Gemini 4',
        workspace: 'share',
      }),
    })
    expect(add?.target).toContain('@auditor')
    expect(add?.target).toContain('Gemini 4')

    const model = agyLabel({
      title: 'Run swarm',
      rawInput: JSON.stringify({ action: 'model', name: 'auditor', model: 'Claude 4' }),
    })
    expect(model?.target).toBe('@auditor → Claude 4')

    const kill = agyLabel({
      title: 'Run swarm',
      rawInput: JSON.stringify({ action: 'kill', name: 'auditor' }),
    })
    expect(kill?.target).toBe('@auditor')

    expect(
      agyLabel({ title: 'Run swarm', rawInput: JSON.stringify({ action: 'status' }) }),
    ).not.toBeNull()
    expect(
      agyLabel({ title: 'Run swarm', rawInput: JSON.stringify({ action: 'models' }) }),
    ).not.toBeNull()

    const post = agyLabel({
      title: 'Run post_message',
      rawInput: JSON.stringify({ channel: 'backend', message: '第一行摘要\n第二行详情' }),
    })
    expect(post?.target).toBe('#backend · 第一行摘要')

    const read = agyLabel({
      title: 'read_board',
      rawInput: JSON.stringify({ since: 4 }),
    })
    expect(read?.target).toBe('#4+')

    expect(agyLabel({ title: 'Run swarm_wait', rawInput: '' })).not.toBeNull()
  })

  it('将已完成的只读轮询类 Swarm 工具归为查询组字符 g，写操作保持 t', () => {
    const readEntry = makeToolEntry({ id: 't1', title: 'Run read_board', rawInput: '{}' })
    const waitEntry = makeToolEntry({ id: 't2', title: 'Run swarm_wait', rawInput: '' })
    const statusEntry = makeToolEntry({
      id: 't3',
      title: 'Run swarm',
      rawInput: JSON.stringify({ action: 'status' }),
    })
    const addEntry = makeToolEntry({
      id: 't4',
      title: 'Run swarm',
      rawInput: JSON.stringify({ action: 'add', name: 'auditor' }),
    })

    expect(isQuietSwarmTool(readEntry)).toBe(true)
    expect(isQuietSwarmTool(waitEntry)).toBe(true)
    expect(isQuietSwarmTool(statusEntry)).toBe(true)
    expect(isQuietSwarmTool(addEntry)).toBe(false)
    expect(isSwarmToolEntry(addEntry)).toBe(true)

    const state: ThreadState = {
      session: makeSessionView({ id: 'coord', title: 'coord' }),
      order: ['t1', 't2', 't3', 't4'],
      byId: { t1: readEntry, t2: waitEntry, t3: statusEntry, t4: addEntry },
    }
    expect(signatureOf(state)).toBe('gggt')
  })

  it('定位首个 Swarm 触发后的第一条非空 agent 回复作为唯一收据卡锚点', () => {
    const byId: Record<string, ThreadEntry> = {
      u1: { kind: 'user', id: 'u1', content: [{ type: 'text', text: '/swarm 启动重构' }] },
      t1: makeToolEntry({
        id: 't1',
        title: 'Run swarm',
        rawInput: JSON.stringify({ action: 'title', title: 'X' }),
      }),
      a1: {
        kind: 'agent',
        id: 'a1',
        markdown: '已组建 Swarm 并分配任务。',
        attachments: [],
        streaming: false,
      },
      a2: {
        kind: 'agent',
        id: 'a2',
        markdown: '第二条汇总消息。',
        attachments: [],
        streaming: false,
      },
    }
    expect(findSwarmReceiptAnchor(['u1', 't1', 'a1', 'a2'], byId)).toBe('a1')
    expect(findSwarmReceiptAnchor(['u1', 't1'], byId)).toBeNull()
  })
})

describe('D1 Live Dock、D3 Worker 门控与 D4 斜杠菜单拦截', () => {
  it('Live Dock 在传入 swarm 时生成 P4 条目且待审批时切换 amber，不传时回归不变', () => {
    const base = {
      computer: null,
      computerWaitingApp: null,
      computerStopping: false,
      browser: null,
      devices: [],
      terminals: [],
      background: null,
      hasAgent: true,
    }
    expect(buildDockEntries(base)).toEqual([])

    const entries = buildDockEntries({
      ...base,
      swarm: {
        title: '测试团队',
        activeCount: 2,
        totalCount: 3,
        postCount: 8,
        waitingApprovalCount: 0,
        latestPost: { seq: 8, agent: 'auditor', preview: '完成审计' },
      },
    })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ key: 'swarm', kind: 'swarm', priority: 4, tone: 'neutral' })

    const alertEntries = buildDockEntries({
      ...base,
      swarm: {
        title: '测试团队',
        activeCount: 1,
        totalCount: 2,
        postCount: 4,
        waitingApprovalCount: 1,
      },
    })
    expect(alertEntries[0]?.tone).toBe('amber')
  })

  it('Worker 底栏正确区分直连私信、已移除只读与普通子代理回退', () => {
    const activeMember = {
      coordinatorSessionId: 'coord',
      name: 'auditor',
      role: 'worker' as const,
      model: 'Gemini 4',
      workspaceMode: 'share' as const,
      directPromptable: true,
      killed: false,
    }
    expect(resolveSwarmWorkerBarMode({ swarmMember: null, archived: false, away: false })).toBe(
      'readonly',
    )
    expect(
      resolveSwarmWorkerBarMode({ swarmMember: activeMember, archived: false, away: false }),
    ).toBe('direct')
    expect(
      resolveSwarmWorkerBarMode({ swarmMember: activeMember, archived: true, away: false }),
    ).toBe('readonly')
    expect(
      resolveSwarmWorkerBarMode({ swarmMember: activeMember, archived: false, away: true }),
    ).toBe('readonly')
    expect(
      resolveSwarmWorkerBarMode({
        swarmMember: { ...activeMember, directPromptable: false },
        archived: false,
        away: false,
      }),
    ).toBe('readonly')
    expect(
      resolveSwarmWorkerBarMode({
        swarmMember: { ...activeMember, killed: true },
        archived: false,
        away: false,
      }),
    ).toBe('killed')
  })

  it('精确拦截 /swarm board 并置顶多代理斜杠命令', () => {
    expect(isSwarmBoardCommand('/swarm board')).toBe(true)
    expect(isSwarmBoardCommand('  /SWARM   Board  ')).toBe(true)
    expect(isSwarmBoardCommand('/swarm')).toBe(false)
    expect(isSwarmBoardCommand('/swarm board extra')).toBe(false)
    expect(isSwarmBoardCommand('run /swarm board')).toBe(false)

    const fakeT = ((key: string) => key) as unknown as TFunction<'composer'>
    const builtins = builtinCommands(true, fakeT, { hasSwarm: true })
    expect(builtins.map((c) => c.name)).toEqual(['swarm board', 'btw'])
    expect(builtinCommands(false, fakeT, { hasSwarm: false })).toEqual([])

    const commands: SlashCommand[] = [
      { name: 'compact', description: 'compact' },
      { name: 'swarm', description: 'swarm', kind: 'skill' },
      ...builtins,
      { name: 'plan', description: 'plan' },
    ]
    expect(isMultiAgentSlashCommand(commands[1]!)).toBe(true)
    expect(prioritizeSlashCommands(commands).map((c) => c.name)).toEqual([
      'swarm board',
      'swarm',
      'compact',
      'btw',
      'plan',
    ])
    expect(orderSlashMatches(commands, '').map((c) => c.name)).toEqual([
      'swarm board',
      'swarm',
      'compact',
      'btw',
      'plan',
    ])
    // 输入 `b` 时前缀匹配 `btw` 不被包含匹配的 `swarm board` 抢占。
    expect(orderSlashMatches(commands, 'b').map((c) => c.name)).toEqual(['btw', 'swarm board'])
  })
})
