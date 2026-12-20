import { describe, expect, it } from 'vitest'
import {
  assignSwarmMemberColors,
  computeSwarmTimelineSpan,
  countSwarmActivity,
  DEFAULT_SWARM_CHANNEL,
  DEFAULT_SWARM_PANE_VISIBILITY,
  deriveSwarmBadgeSummary,
  deriveSwarmBoardMessages,
  deriveSwarmFilterableFocusIds,
  deriveSwarmLanes,
  deriveSwarmLanesCollapsedSummary,
  deriveSwarmOverview,
  deriveSwarmStatus,
  inferSwarmMemberRole,
  inferSwarmNaiveOffsetFromCreatedAt,
  inferSwarmNaiveTimezoneOffsetMs,
  inferSwarmPostKind,
  inferSwarmWorkerRole,
  isSwarmMemberInfo,
  isSwarmSnapshot,
  normalizeSwarmChannel,
  normalizeSwarmWorkspaceMode,
  parseExplicitUtcTimestamp,
  parseNaiveSwarmTimestampAsUtc,
  parseSwarmMentions,
  parseSwarmRefs,
  parseSwarmTimestamp,
  resolveSwarmFocus,
  resolveSwarmPaneVisibility,
  revealSwarmApprovalVisibility,
  revealSwarmMessagesVisibility,
  stripSwarmPostTitle,
  SWARM_MAX_MAX_SPAN_MS,
  SWARM_MAX_MIN_SPAN_MS,
  SWARM_PANEL_SPAN_MS,
  swarmBoardMessageInvolvesMember,
  swarmPostMentionsMember,
  toggleSwarmBoardVisibility,
  toggleSwarmLanesVisibility,
  type SwarmMember,
  type SwarmPendingApproval,
  type SwarmPost,
  type SwarmSnapshot,
} from './swarm'

function makeMember(partial: Partial<SwarmMember> & { name: string }): SwarmMember {
  return {
    conversationId: `conv-${partial.name}`,
    role: inferSwarmMemberRole(partial.name),
    state: 'waiting',
    model: 'gemini-4-neon',
    workspaceMode: 'inherit',
    channels: [DEFAULT_SWARM_CHANNEL],
    lastReadSeq: 0,
    lastPostSeq: 0,
    ...partial,
  }
}

function makePost(
  partial: Partial<SwarmPost> & { seq: number; agent: string; text: string },
): SwarmPost {
  return {
    time: '2026-12-08 12:00:00',
    kind: inferSwarmPostKind(partial.text, partial.kind),
    channel: DEFAULT_SWARM_CHANNEL,
    mentions: parseSwarmMentions(partial.text),
    refs: parseSwarmRefs(partial.text),
    ...partial,
  }
}

describe('Swarm 共享模型纯函数', () => {
  describe('成员角色与工作区模式推导', () => {
    it('根据名称与显式角色准确区分 coordinator / verifier / monitor / worker', () => {
      expect(inferSwarmMemberRole('coordinator')).toBe('coordinator')
      expect(inferSwarmMemberRole('coordinator-1')).toBe('coordinator')
      expect(inferSwarmMemberRole('verifier')).toBe('verifier')
      expect(inferSwarmMemberRole('ui-verifier')).toBe('verifier')
      expect(inferSwarmMemberRole('api_verifier-2')).toBe('verifier')
      expect(inferSwarmMemberRole('monitor')).toBe('monitor')
      expect(inferSwarmMemberRole('monitor-1')).toBe('monitor')
      expect(inferSwarmMemberRole('monitor-health')).toBe('monitor')
      expect(inferSwarmMemberRole('swarm-monitor')).toBe('monitor')
      expect(inferSwarmMemberRole('auditor')).toBe('worker')
      expect(inferSwarmMemberRole('worker-1')).toBe('worker')
      expect(inferSwarmMemberRole('custom', 'verifier')).toBe('verifier')
      expect(inferSwarmMemberRole('custom', 'monitor')).toBe('monitor')
      expect(inferSwarmWorkerRole('coordinator')).toBe('worker')
      expect(inferSwarmWorkerRole('ui-verifier')).toBe('verifier')
    })

    it('规范化工作区模式并对非法值回落到 inherit', () => {
      expect(normalizeSwarmWorkspaceMode('share')).toBe('share')
      expect(normalizeSwarmWorkspaceMode('BRANCH')).toBe('branch')
      expect(normalizeSwarmWorkspaceMode('inherit')).toBe('inherit')
      expect(normalizeSwarmWorkspaceMode('unknown')).toBe('inherit')
      expect(normalizeSwarmWorkspaceMode(null)).toBe('inherit')
    })
  })

  describe('@mention 解析', () => {
    it('保留 @all、@name、@#channel 并按首次出现顺序去重', () => {
      const text = '@coordinator @all 请通知 @#frontend 和 @worker-1（再次确认 @Worker-1）'
      expect(parseSwarmMentions(text)).toEqual(['coordinator', 'all', '#frontend', 'worker-1'])
    })

    it('忽略邮箱地址、npm scoped 包、行内代码与围栏代码块中的误判', () => {
      const text = [
        '联系 dev@example.com 或安装 @types/node，不要误判 `@fake-inline`。',
        '```ts',
        '// @code-worker @all @#secret',
        'const mail = "bot@kettu.sh"',
        '```',
        '~~~md',
        '@tilde-worker',
        '~~~',
        '真实提及：(@echo)，中文后紧跟@verifier-1。',
      ].join('\n')
      expect(parseSwarmMentions(text)).toEqual(['echo', 'verifier-1'])
    })
  })

  describe('#seq 引用解析', () => {
    it('提取合法正整数帖子引用并过滤十六进制色值、代码块、URL 锚点与频道提及', () => {
      const text = [
        '参考 #12、#3 与重复的 #12；忽略 #0、#123abc、#fff、&#39;、https://a.b/#99 和 @#42。',
        '行内 `#77` 与围栏代码块：',
        '```',
        'see #88',
        '```',
        '最后看 #105！',
      ].join('\n')
      expect(parseSwarmRefs(text)).toEqual([12, 3, 105])
    })
  })

  describe('帖子语义类型判定', () => {
    it('优先采信显式 brief，并根据非代码块正文判定 done / stall / normal', () => {
      expect(inferSwarmPostKind('@echo Do work', 'brief')).toBe('brief')
      expect(inferSwarmPostKind('@coordinator [done] 已完成校验')).toBe('done')
      expect(inferSwarmPostKind('@coordinator [DONE] all green')).toBe('done')
      expect(inferSwarmPostKind('@coordinator [stall] 缺少测试凭据')).toBe('stall')
      expect(inferSwarmPostKind('@coordinator [stalled] 卡在编译')).toBe('stall')
      expect(inferSwarmPostKind('普通讨论，没有标记')).toBe('normal')
      // 代码块内的 [done] / [stall] 不得误触发
      expect(inferSwarmPostKind('示例用法：`[done]`\n```\n[stall]\n```')).toBe('normal')
    })
  })

  describe('概览与徽标摘要推导', () => {
    it('无显式概览文件时自动归并分片工作流并统计 doneCount / totalCount', () => {
      const members: SwarmMember[] = [
        makeMember({ name: 'coordinator', state: 'waiting', lastPostSeq: 1 }),
        makeMember({ name: 'worker-1', state: 'waiting', lastPostSeq: 2 }),
        makeMember({ name: 'worker-2', state: 'working', lastPostSeq: 3 }),
        makeMember({ name: 'ui-verifier', state: 'waiting', lastPostSeq: 0 }),
      ]
      const posts: SwarmPost[] = [
        makePost({
          seq: 1,
          agent: 'coordinator',
          text: '@worker-1 @worker-2 开始执行',
          kind: 'brief',
        }),
        makePost({ seq: 2, agent: 'worker-1', text: '@coordinator [done] 分片 1 完成' }),
        makePost({ seq: 3, agent: 'worker-2', text: '正在处理 #1' }),
      ]

      const overview = deriveSwarmOverview(members, posts)
      expect(overview.doneCount).toBe(1)
      expect(overview.totalCount).toBe(3)
      expect(overview.streams).toEqual([
        {
          id: 'worker',
          title: 'worker',
          members: ['worker-1', 'worker-2'],
          doneCount: 1,
          totalCount: 2,
          status: 'active',
        },
        {
          id: 'ui-verifier',
          title: 'ui-verifier',
          members: ['ui-verifier'],
          doneCount: 0,
          totalCount: 1,
          status: 'pending',
        },
      ])
      expect(deriveSwarmStatus(members, overview, posts.length)).toBe('active')
    })

    it('存在显式 plan.json 结构时优先采用其中的目标与工作流分组', () => {
      const members: SwarmMember[] = [
        makeMember({ name: 'coordinator', state: 'waiting' }),
        makeMember({ name: 'auditor', state: 'waiting', lastPostSeq: 2 }),
        makeMember({ name: 'fixer', state: 'waiting', lastPostSeq: 3 }),
      ]
      const posts: SwarmPost[] = [
        makePost({ seq: 1, agent: 'coordinator', text: '@auditor @fixer go', kind: 'brief' }),
        makePost({ seq: 2, agent: 'auditor', text: '@coordinator [done] audit ok' }),
        makePost({ seq: 3, agent: 'fixer', text: '@coordinator [done] fix ok' }),
      ]

      const overview = deriveSwarmOverview(members, posts, {
        goal: { title: 'Fix split panes', line: 'Audit and verify both themes.' },
        threads: [
          {
            id: 't-split',
            title: 'Split pane cards',
            goal: 'Clean headers',
            tasks: ['auditor', 'fixer'],
          },
        ],
      })
      expect(overview.goal).toBe('Fix split panes — Audit and verify both themes.')
      expect(overview.doneCount).toBe(2)
      expect(overview.totalCount).toBe(2)
      expect(overview.streams).toEqual([
        {
          id: 't-split',
          title: 'Split pane cards',
          goal: 'Clean headers',
          members: ['auditor', 'fixer'],
          doneCount: 2,
          totalCount: 2,
          status: 'done',
        },
      ])
      expect(deriveSwarmStatus(members, overview, posts.length)).toBe('done')
    })

    it('正确推导 SwarmBadgeSummary（含活跃/存活计数、待审批数与最新帖子预览截断）', () => {
      const longText = `  @coordinator   ${'测试长文本'.repeat(40)}  `
      const members: SwarmMember[] = [
        makeMember({ name: 'coordinator', state: 'working' }),
        makeMember({ name: 'echo', state: 'working' }),
        makeMember({ name: 'idle-worker', state: 'waiting' }),
        makeMember({ name: 'gone-worker', state: 'killed' }),
      ]
      const posts: SwarmPost[] = [
        makePost({ seq: 1, agent: 'coordinator', text: '@echo hi', kind: 'brief' }),
        makePost({ seq: 2, agent: 'echo', text: longText }),
      ]
      const overview = deriveSwarmOverview(members, posts)
      const snapshot: SwarmSnapshot = {
        swarmId: 'coord-1',
        title: 'Smoke Test',
        status: deriveSwarmStatus(members, overview, posts.length),
        createdAt: '2026-12-08T19:57:34Z',
        source: 'disk',
        members,
        posts,
        channels: [DEFAULT_SWARM_CHANNEL],
        overview,
      }

      const badge = deriveSwarmBadgeSummary(snapshot, 2)
      expect(badge.title).toBe('Smoke Test')
      expect(badge.activeCount).toBe(2)
      expect(badge.totalCount).toBe(3)
      expect(badge.postCount).toBe(2)
      expect(badge.waitingApprovalCount).toBe(2)
      expect(badge.latestPost?.seq).toBe(2)
      expect(badge.latestPost?.agent).toBe('echo')
      expect(badge.latestPost?.preview.endsWith('…')).toBe(true)
      expect([...badge.latestPost!.preview].length).toBeLessThanOrEqual(121)
      expect(isSwarmSnapshot(snapshot)).toBe(true)
      expect(isSwarmSnapshot({ swarmId: '' })).toBe(false)
      expect(
        isSwarmMemberInfo({
          coordinatorSessionId: 's-root',
          name: 'echo',
          role: 'worker',
          model: 'gemini-4-neon',
          workspaceMode: 'share',
          killed: false,
          directPromptable: true,
        }),
      ).toBe(true)
      expect(isSwarmMemberInfo({ name: 'echo' })).toBe(false)
    })

    it('keeps swarm status done and converges all-killed workstreams without [done] tags even while coordinator chats (#6073)', () => {
      const members: SwarmMember[] = [
        makeMember({ name: 'coordinator', role: 'coordinator', state: 'working', lastPostSeq: 1 }),
        makeMember({ name: 'reviewer-a', role: 'worker', state: 'killed', lastPostSeq: 2 }),
        makeMember({ name: 'reviewer-b', role: 'worker', state: 'killed', lastPostSeq: 3 }),
      ]
      const posts: SwarmPost[] = [
        makePost({
          seq: 1,
          agent: 'coordinator',
          text: '@reviewer-a @reviewer-b review',
          kind: 'brief',
        }),
        makePost({ seq: 2, agent: 'reviewer-a', text: '@coordinator [done] clean' }),
        // reviewer-b reported back without a literal [done] tag before being killed.
        makePost({
          seq: 3,
          agent: 'reviewer-b',
          text: '@coordinator finished checking everything',
        }),
      ]

      const explicitOverview = deriveSwarmOverview(members, posts, {
        threads: [{ id: 'review', title: 'Review', tasks: ['reviewer-a', 'reviewer-b'] }],
      })
      expect(explicitOverview.doneCount).toBe(2)
      expect(explicitOverview.totalCount).toBe(2)
      expect(explicitOverview.streams).toEqual([
        {
          id: 'review',
          title: 'Review',
          members: ['reviewer-a', 'reviewer-b'],
          doneCount: 2,
          totalCount: 2,
          status: 'done',
        },
      ])
      expect(deriveSwarmStatus(members, explicitOverview, posts.length)).toBe('done')

      const snapshot: SwarmSnapshot = {
        swarmId: 'coord-ended',
        title: 'Ended Swarm',
        status: deriveSwarmStatus(members, explicitOverview, posts.length),
        createdAt: '2026-12-08T19:57:34Z',
        source: 'disk',
        members,
        posts,
        channels: [DEFAULT_SWARM_CHANNEL],
        overview: explicitOverview,
      }
      expect(deriveSwarmBadgeSummary(snapshot).activeCount).toBe(0)
      expect(countSwarmActivity(snapshot, [])).toEqual({ workingCount: 0, needsYouCount: 0 })
      expect(deriveSwarmLanes(snapshot, [], Date.parse('2026-12-08T20:00:00Z')).workingCount).toBe(
        0,
      )

      // Auto-grouped streams where no worker posted [done] also converge to done once all are killed.
      const noDonePosts: SwarmPost[] = [
        makePost({
          seq: 1,
          agent: 'coordinator',
          text: '@reviewer-a @reviewer-b go',
          kind: 'brief',
        }),
        makePost({ seq: 2, agent: 'reviewer-a', text: '@coordinator report A' }),
        makePost({ seq: 3, agent: 'reviewer-b', text: '@coordinator report B' }),
      ]
      const autoOverview = deriveSwarmOverview(members, noDonePosts)
      expect(autoOverview.streams.every((s) => s.status === 'done')).toBe(true)
      expect(autoOverview.doneCount).toBe(2)
      expect(autoOverview.totalCount).toBe(2)
      expect(deriveSwarmStatus(members, autoOverview, noDonePosts.length)).toBe('done')

      // Brand-new bootstrapping swarm (0 workers yet) stays active while coordinator works.
      const bootstrapMembers: SwarmMember[] = [
        makeMember({ name: 'coordinator', role: 'coordinator', state: 'working' }),
      ]
      const bootstrapOverview = deriveSwarmOverview(bootstrapMembers, [])
      expect(deriveSwarmStatus(bootstrapMembers, bootstrapOverview, 0)).toBe('active')

      // Adding a new living worker later reactivates the swarm, and partial kill stays active.
      const revivedMembers: SwarmMember[] = [
        ...members,
        makeMember({ name: 'fixer-1', role: 'worker', state: 'working', lastPostSeq: 0 }),
      ]
      const revivedOverview = deriveSwarmOverview(revivedMembers, posts, {
        threads: [{ id: 'fix', title: 'Fix', tasks: ['reviewer-b', 'fixer-1'] }],
      })
      expect(revivedOverview.streams[0]?.status).toBe('active')
      expect(revivedOverview.streams[0]?.doneCount).toBe(0)
      expect(deriveSwarmStatus(revivedMembers, revivedOverview, posts.length)).toBe('active')
    })
  })

  describe('成员泳道与消息板推导', () => {
    const at = (h: number, m: number, s = 0) => Date.UTC(2026, 11, 13, h, m, s)
    const iso = (h: number, m: number, s = 0) => new Date(at(h, m, s)).toISOString()

    function makeSnapshot(
      members: SwarmMember[],
      posts: SwarmPost[],
      createdAt: string | null = iso(11, 41),
    ): SwarmSnapshot {
      const overview = deriveSwarmOverview(members, posts)
      return {
        swarmId: 'swarm-1',
        title: 'Refactor ACP stream parser',
        status: deriveSwarmStatus(members, overview, posts.length),
        createdAt,
        source: 'disk',
        members,
        posts,
        channels: [DEFAULT_SWARM_CHANNEL],
        overview,
      }
    }

    it('按固定规则分配成员颜色：协调者固定蓝，其余成员按加入顺序循环紫/绿/青/粉', () => {
      const colors = assignSwarmMemberColors([
        makeMember({ name: 'coordinator', role: 'coordinator' }),
        makeMember({ name: 'parser' }),
        makeMember({ name: 'api' }),
        makeMember({ name: 'verifier' }),
        makeMember({ name: 'monitor' }),
        makeMember({ name: 'extra' }),
      ])
      expect(colors).toEqual({
        coordinator: 'blue',
        parser: 'purple',
        api: 'green',
        verifier: 'cyan',
        monitor: 'pink',
        extra: 'purple',
      })
    })

    it('剥离帖子首行 Markdown 语法与 [done]/[stall] 标记作为块标题', () => {
      expect(stripSwarmPostTitle('[done] **Chunk parsing** now lives in `parseChunk()`')).toBe(
        'Chunk parsing now lives in parseChunk()',
      )
      expect(stripSwarmPostTitle('## [done]: [Fix mapper](https://example.com)\nsecond line')).toBe(
        'Fix mapper',
      )
      expect(stripSwarmPostTitle('[done]\n- Actual title on second line')).toBe(
        'Actual title on second line',
      )
      expect(stripSwarmPostTitle('[stall] Blocked: merge conflict in `connection.ts`')).toBe(
        'Blocked: merge conflict in connection.ts',
      )
    })

    it('从 brief / done / @mention / #seq 引用推导完成块与交接线，并让空闲协调者不画运行块', () => {
      const members: SwarmMember[] = [
        makeMember({ name: 'coordinator', state: 'waiting', model: 'Gemini 4 Neon' }),
        makeMember({
          name: 'parser',
          state: 'working',
          model: 'Gemini 4 Neon',
          summary: 'Tidying chunk types',
        }),
        makeMember({ name: 'api', state: 'waiting', model: 'Gemini 4 Carbon' }),
        makeMember({ name: 'verifier', state: 'waiting', model: 'Claude Opus 5.5' }),
      ]
      const posts: SwarmPost[] = [
        makePost({
          seq: 1,
          agent: 'coordinator',
          kind: 'brief',
          time: iso(11, 42),
          text: '@parser Split stream chunk parsing out of mapToolCall.',
        }),
        makePost({
          seq: 2,
          agent: 'coordinator',
          kind: 'brief',
          time: iso(11, 43),
          text: '@api Own session/fork in connection.ts.',
        }),
        makePost({
          seq: 3,
          agent: 'parser',
          time: iso(11, 48),
          text: '[done] **Chunk parsing** now lives in `parseChunk()`\ncommit 8f31c9a\n18 new tests pass @verifier',
        }),
        makePost({
          seq: 4,
          agent: 'verifier',
          time: iso(11, 52),
          // References #3 (authored by parser) without an explicit @parser mention
          text: 'Edge case in #3: empty chunk returns early.',
        }),
        makePost({
          seq: 5,
          agent: 'parser',
          time: iso(11, 54),
          text: '@verifier Fixed. Empty chunks now fall through.',
        }),
      ]
      const now = at(12, 4)
      const lanes = deriveSwarmLanes(makeSnapshot(members, posts), [], now)

      // Coordinator is waiting for teammates -> idle, no running block.
      expect(
        lanes.tasks.filter((t) => t.agentId === 'coordinator' && t.status === 'running'),
      ).toEqual([])
      expect(lanes.workingCount).toBe(1)
      expect(lanes.needsYouCount).toBe(0)

      // Brief -> Done for parser (#1 -> #3), stripped Markdown & [done], plus tooltip summary lines.
      const parserDone1 = lanes.tasks.find((t) => t.id === 'p-3')
      expect(parserDone1).toMatchObject({
        agentId: 'parser',
        status: 'done',
        title: 'Chunk parsing now lives in parseChunk()',
        start: at(11, 42),
        end: at(11, 48),
        summary: ['commit 8f31c9a', '18 new tests pass @verifier'],
        handoffTo: 'p-4',
      })

      // Coordinator brief #1 connects to parser's first block #3.
      const brief1 = lanes.tasks.find((t) => t.id === 'p-1')
      expect(brief1?.handoffTo).toBe('p-3')

      // Verifier's post #4 starts from parser's @verifier post #3 and hands off via #3 ref to parser #5.
      const verifierReview = lanes.tasks.find((t) => t.id === 'p-4')
      expect(verifierReview).toMatchObject({
        agentId: 'verifier',
        status: 'done',
        start: at(11, 48),
        end: at(11, 52),
        handoffTo: 'p-5',
      })

      // Parser's post #5 was triggered by verifier's #3 reference at 11:52.
      const parserFix = lanes.tasks.find((t) => t.id === 'p-5')
      expect(parserFix).toMatchObject({
        agentId: 'parser',
        status: 'done',
        start: at(11, 52),
        end: at(11, 54),
      })

      // Parser's ongoing work extends to now (end omitted) with member summary title.
      const parserRun = lanes.tasks.find((t) => t.id === 'run-parser')
      expect(parserRun).toMatchObject({
        agentId: 'parser',
        status: 'running',
        title: 'Tidying chunk types',
        start: at(11, 54),
      })
      expect(parserRun?.end).toBeUndefined()
    })

    it('支持 @all 触发块与交接线，以及没人找他时取上一条帖子或发帖前 1 分钟的较晚者', () => {
      const members: SwarmMember[] = [
        makeMember({ name: 'coordinator', state: 'waiting' }),
        makeMember({ name: 'monitor', state: 'waiting' }),
        makeMember({ name: 'worker', state: 'waiting' }),
      ]
      const posts: SwarmPost[] = [
        // Unprompted first post by monitor -> starts 1m before posting (11:49..11:50).
        makePost({ seq: 1, agent: 'monitor', time: iso(11, 50), text: 'Watch started.' }),
        // Second unprompted post 30s later -> starts at previous post (11:50..11:50:30).
        makePost({ seq: 2, agent: 'monitor', time: iso(11, 50, 30), text: 'Heartbeat ok.' }),
        // Third unprompted post 5m later -> starts 1m before posting (11:54:30..11:55:30).
        makePost({ seq: 3, agent: 'monitor', time: iso(11, 55, 30), text: 'Still quiet.' }),
        // Coordinator broadcasts @all -> wakes worker.
        makePost({ seq: 4, agent: 'coordinator', time: iso(11, 56), text: '@all Wrap up now.' }),
        makePost({ seq: 5, agent: 'worker', time: iso(11, 58), text: '[done] Wrapped up.' }),
      ]
      const lanes = deriveSwarmLanes(makeSnapshot(members, posts), [], at(12, 0))

      expect(lanes.tasks.find((t) => t.id === 'p-1')).toMatchObject({
        start: at(11, 49),
        end: at(11, 50),
      })
      expect(lanes.tasks.find((t) => t.id === 'p-2')).toMatchObject({
        start: at(11, 50),
        end: at(11, 50, 30),
      })
      expect(lanes.tasks.find((t) => t.id === 'p-3')).toMatchObject({
        start: at(11, 54, 30),
        end: at(11, 55, 30),
      })
      expect(lanes.tasks.find((t) => t.id === 'p-4')?.handoffTo).toBe('p-5')
      expect(lanes.tasks.find((t) => t.id === 'p-5')).toMatchObject({
        start: at(11, 56),
        end: at(11, 58),
      })
    })

    it('推导 [stall] 红色停滞块：持续到再次发帖（或 now），并在被触发解除后衔接下一完成块', () => {
      const members: SwarmMember[] = [
        makeMember({ name: 'coordinator', state: 'waiting' }),
        makeMember({ name: 'api', state: 'waiting' }),
        makeMember({ name: 'parser', state: 'waiting' }),
      ]
      const posts: SwarmPost[] = [
        // api stalls at 11:45 and posts again at 11:52 without external trigger -> red 11:45..11:52.
        makePost({
          seq: 1,
          agent: 'api',
          time: iso(11, 45),
          text: '[stall] Blocked: merge conflict in connection.ts',
        }),
        makePost({
          seq: 2,
          agent: 'api',
          time: iso(11, 52),
          text: 'Resolved conflict and continued.',
        }),
        // parser stalls at 11:50 and never posts again -> open red block from 11:50 to now.
        makePost({
          seq: 3,
          agent: 'parser',
          time: iso(11, 50),
          text: '[stall] Waiting on fixture schema',
        }),
      ]
      const lanes = deriveSwarmLanes(makeSnapshot(members, posts), [], at(12, 0))

      const closedStall = lanes.tasks.find((t) => t.id === 'stall-1')
      expect(closedStall).toMatchObject({
        agentId: 'api',
        status: 'failed',
        title: 'Blocked: merge conflict in connection.ts',
        start: at(11, 45),
        end: at(11, 52),
      })

      const openStall = lanes.tasks.find((t) => t.id === 'stall-3')
      expect(openStall).toMatchObject({
        agentId: 'parser',
        status: 'failed',
        title: 'Waiting on fixture schema',
        start: at(11, 50),
      })
      expect(openStall?.end).toBeUndefined()
      // Stalled blocks never count as running or needs you.
      expect(lanes.workingCount).toBe(0)
      expect(lanes.needsYouCount).toBe(0)
    })

    it('仅由待审批请求推导橙色 Needs you 块，waiting 状态不算，且与顶栏计数口径一致', () => {
      const members: SwarmMember[] = [
        makeMember({ name: 'coordinator', state: 'waiting' }),
        makeMember({ name: 'parser', state: 'working', summary: 'Tidying chunk types' }),
        // verifier's turn is open while awaiting permission, so snapshot reports state === 'working'
        makeMember({ name: 'verifier', state: 'working', summary: 'Running tests' }),
        makeMember({ name: 'api', state: 'waiting' }),
      ]
      const posts: SwarmPost[] = [
        makePost({
          seq: 1,
          agent: 'verifier',
          time: iso(11, 57),
          text: '@you Can I run the integration suite? It opens a local port on 4319.',
        }),
      ]
      const approvals: SwarmPendingApproval[] = [
        {
          memberName: 'verifier',
          sessionId: 'sess-verifier',
          entryId: 'entry-42',
          requestId: 'req-42',
          title: 'Run the integration suite',
          ask: 'pnpm vitest --project acp-integration opens a local port on 4319.',
          requestedAt: at(11, 57, 30),
          approveOptionId: 'allow_once',
          rejectOptionId: 'reject_once',
        },
      ]
      const snapshot = makeSnapshot(members, posts)
      const lanes = deriveSwarmLanes(snapshot, approvals, at(12, 4))

      expect(lanes.workingCount).toBe(1)
      expect(lanes.needsYouCount).toBe(1)
      expect(countSwarmActivity(snapshot, approvals)).toEqual({
        workingCount: 1,
        needsYouCount: 1,
      })

      const waitingTask = lanes.tasks.find((t) => t.status === 'waiting')
      expect(waitingTask).toMatchObject({
        agentId: 'verifier',
        title: 'Run the integration suite',
        ask: 'pnpm vitest --project acp-integration opens a local port on 4319.',
        start: at(11, 57, 30),
      })
      expect(waitingTask?.end).toBeUndefined()
      // Verifier must not also emit a running block while awaiting approval.
      expect(lanes.tasks.some((t) => t.agentId === 'verifier' && t.status === 'running')).toBe(
        false,
      )

      // Board question to `you` carries `question` (Needs you) while pending, and flips to `ask` once settled.
      const boardPending = deriveSwarmBoardMessages(snapshot, approvals)
      expect(boardPending[0]).toMatchObject({ from: 'verifier', to: 'you', kind: 'question' })
      const boardSettled = deriveSwarmBoardMessages(snapshot, [])
      expect(boardSettled[0]).toMatchObject({ from: 'verifier', to: 'you', kind: 'ask' })
    })

    it('按侧栏固定 12 分钟、最大化 10 分钟到 2 小时计算泳道时间窗口', () => {
      expect(computeSwarmTimelineSpan({ startedAt: at(11, 41), now: at(12, 4) }, false)).toBe(
        SWARM_PANEL_SPAN_MS,
      )
      expect(computeSwarmTimelineSpan({ startedAt: at(11, 41), now: at(12, 4) }, true)).toBe(
        23 * 60_000,
      )
      expect(computeSwarmTimelineSpan({ startedAt: at(12, 0), now: at(12, 3) }, true)).toBe(
        SWARM_MAX_MIN_SPAN_MS,
      )
      expect(computeSwarmTimelineSpan({ startedAt: at(9, 0), now: at(12, 30) }, true)).toBe(
        SWARM_MAX_MAX_SPAN_MS,
      )
    })
  })

  describe('timezone calibration for naive board timestamps', () => {
    const HOUR_MS = 60 * 60_000
    const MINUTE_MS = 60_000

    function formatLocalClock(utcMs: number): string {
      const d = new Date(utcMs)
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }

    function makeNaiveSnapshot(
      members: SwarmMember[],
      posts: SwarmPost[],
      createdAt: string | null,
    ): SwarmSnapshot {
      const overview = deriveSwarmOverview(members, posts)
      return {
        swarmId: 'swarm-tz',
        title: 'Cross-timezone swarm',
        status: deriveSwarmStatus(members, overview, posts.length),
        createdAt,
        source: 'disk',
        members,
        posts,
        channels: [DEFAULT_SWARM_CHANNEL],
        overview,
      }
    }

    it('distinguishes timezone-naive datetimes from explicit UTC/offset timestamps', () => {
      expect(parseNaiveSwarmTimestampAsUtc('2026-12-14 02:49:52')).toBe(
        Date.UTC(2026, 11, 14, 2, 49, 52),
      )
      expect(parseNaiveSwarmTimestampAsUtc('2026-12-14T02:49:52')).toBe(
        Date.UTC(2026, 11, 14, 2, 49, 52),
      )
      expect(parseNaiveSwarmTimestampAsUtc('2026-12-14 02:49')).toBe(
        Date.UTC(2026, 11, 14, 2, 49, 0),
      )
      expect(parseNaiveSwarmTimestampAsUtc('2026-12-14 02:49:52.5')).toBe(
        Date.UTC(2026, 11, 14, 2, 49, 52, 500),
      )
      expect(parseNaiveSwarmTimestampAsUtc('2026-12-14 02:49:52.123456')).toBe(
        Date.UTC(2026, 11, 14, 2, 49, 52, 123),
      )

      // Explicit timezone suffixes, short clocks, and invalid dates are not naive datetimes.
      expect(parseNaiveSwarmTimestampAsUtc('2026-12-13T18:49:52Z')).toBeNull()
      expect(parseNaiveSwarmTimestampAsUtc('2026-12-14T02:49:52+08:00')).toBeNull()
      expect(parseNaiveSwarmTimestampAsUtc('2026-12-13T10:49:52-0800')).toBeNull()
      expect(parseNaiveSwarmTimestampAsUtc('12:00')).toBeNull()
      expect(parseNaiveSwarmTimestampAsUtc('2026-02-29 12:00:00')).toBeNull()
      expect(parseNaiveSwarmTimestampAsUtc('')).toBeNull()

      // Explicit UTC/offset parser handles Z, +/-HH:MM, +/-HHMM, and rejects naive strings.
      const expected = Date.UTC(2026, 11, 13, 18, 49, 52)
      expect(parseExplicitUtcTimestamp('2026-12-13T18:49:52Z')).toBe(expected)
      expect(parseExplicitUtcTimestamp('2026-12-13 18:49:52z')).toBe(expected)
      expect(parseExplicitUtcTimestamp('2026-12-14T02:49:52+08:00')).toBe(expected)
      expect(parseExplicitUtcTimestamp('2026-12-13T10:49:52-0800')).toBe(expected)
      expect(parseExplicitUtcTimestamp('2026-12-14T00:19:52+05:30')).toBe(expected)
      expect(parseExplicitUtcTimestamp('2026-12-14 02:49:52')).toBeNull()
      expect(parseExplicitUtcTimestamp('2026-02-29T12:00:00Z')).toBeNull()
    })

    it('infers writer offsets across IANA 15-minute steps for created_at and mtime anchors', () => {
      const anchor = Date.UTC(2026, 11, 13, 18, 49, 52)

      // created_at anchor ('after'): post occurs at or shortly after anchor, with up to 60s negative jitter.
      expect(inferSwarmNaiveTimezoneOffsetMs(anchor + 8 * HOUR_MS, anchor, 'after')).toBe(
        8 * HOUR_MS,
      )
      expect(inferSwarmNaiveTimezoneOffsetMs(anchor - 8 * HOUR_MS + 2_000, anchor, 'after')).toBe(
        -8 * HOUR_MS,
      )
      expect(
        inferSwarmNaiveTimezoneOffsetMs(
          anchor + 5 * HOUR_MS + 30 * MINUTE_MS + 45_000,
          anchor,
          'after',
        ),
      ).toBe(5 * HOUR_MS + 30 * MINUTE_MS)
      expect(
        inferSwarmNaiveTimezoneOffsetMs(anchor + 5 * HOUR_MS + 45 * MINUTE_MS, anchor, 'after'),
      ).toBe(5 * HOUR_MS + 45 * MINUTE_MS)
      expect(inferSwarmNaiveTimezoneOffsetMs(anchor - 30_000, anchor, 'after')).toBe(0)
      expect(Object.is(inferSwarmNaiveTimezoneOffsetMs(anchor - 30_000, anchor, 'after'), 0)).toBe(
        true,
      )
      expect(inferSwarmNaiveTimezoneOffsetMs(anchor - 12 * HOUR_MS, anchor, 'after')).toBe(
        -12 * HOUR_MS,
      )
      expect(inferSwarmNaiveTimezoneOffsetMs(anchor + 14 * HOUR_MS + 5_000, anchor, 'after')).toBe(
        14 * HOUR_MS,
      )
      // Out-of-range offsets (> +14h or < -12h) are rejected.
      expect(inferSwarmNaiveTimezoneOffsetMs(anchor + 24 * HOUR_MS, anchor, 'after')).toBeNull()
      expect(inferSwarmNaiveTimezoneOffsetMs(anchor - 15 * HOUR_MS, anchor, 'after')).toBeNull()

      // mtime anchor ('before'): last post occurs at or shortly before mtime, with up to 60s positive jitter.
      expect(inferSwarmNaiveTimezoneOffsetMs(anchor + 8 * HOUR_MS - 3_000, anchor, 'before')).toBe(
        8 * HOUR_MS,
      )
      expect(inferSwarmNaiveTimezoneOffsetMs(anchor - 8 * HOUR_MS - 90_000, anchor, 'before')).toBe(
        -8 * HOUR_MS,
      )
      expect(
        inferSwarmNaiveTimezoneOffsetMs(
          anchor + 5 * HOUR_MS + 30 * MINUTE_MS - 5_000,
          anchor,
          'before',
        ),
      ).toBe(5 * HOUR_MS + 30 * MINUTE_MS)
      const utcBefore = inferSwarmNaiveTimezoneOffsetMs(anchor - 5_000, anchor, 'before')
      expect(utcBefore).toBe(0)
      expect(Object.is(utcBefore, 0)).toBe(true)
      expect(inferSwarmNaiveTimezoneOffsetMs(anchor + 8 * HOUR_MS + 60_000, anchor, 'before')).toBe(
        8 * HOUR_MS,
      )
      expect(inferSwarmNaiveTimezoneOffsetMs(anchor - 20 * HOUR_MS, anchor, 'before')).toBeNull()
      expect(inferSwarmNaiveTimezoneOffsetMs(anchor + 20 * HOUR_MS, anchor, 'before')).toBeNull()
    })

    it('reproduces and fixes the UTC+8 naive board.jsonl vs UTC created_at 16h shift bug', () => {
      const members: SwarmMember[] = [
        makeMember({ name: 'coordinator', state: 'waiting' }),
        makeMember({ name: 'worker', state: 'waiting' }),
        makeMember({ name: 'verifier', state: 'working', summary: 'Checking suite' }),
      ]
      const posts: SwarmPost[] = [
        makePost({
          seq: 1,
          agent: 'coordinator',
          kind: 'brief',
          time: '2026-12-14 02:49:52',
          text: '@worker Fix timezone calibration',
        }),
        makePost({
          seq: 2,
          agent: 'worker',
          time: '2026-12-14 02:54:10',
          text: '@verifier [done] Calibrated naive timestamps',
        }),
        makePost({
          seq: 3,
          agent: 'verifier',
          time: '2026-12-14 02:57:50',
          text: '@coordinator Verified under both UTC-8 and UTC+8',
        }),
      ]
      const snapshot = makeNaiveSnapshot(members, posts, '2026-12-13T18:49:52Z')
      const now = Date.parse('2026-12-13T18:59:49Z')
      const lanes = deriveSwarmLanes(snapshot, [], now)

      const t1 = Date.UTC(2026, 11, 13, 18, 49, 52)
      const t2 = Date.UTC(2026, 11, 13, 18, 54, 10)
      const t3 = Date.UTC(2026, 11, 13, 18, 57, 50)

      expect(lanes.tasks.find((t) => t.id === 'p-1')).toMatchObject({
        start: t1 - MINUTE_MS,
        end: t1,
        handoffTo: 'p-2',
      })
      expect(lanes.tasks.find((t) => t.id === 'p-2')).toMatchObject({
        start: t1,
        end: t2,
        handoffTo: 'p-3',
      })
      expect(lanes.tasks.find((t) => t.id === 'p-3')).toMatchObject({
        start: t2,
        end: t3,
      })
      expect(lanes.tasks.find((t) => t.id === 'run-verifier')).toMatchObject({
        start: t3,
        status: 'running',
      })
      expect(lanes.latestActivityAt).toBe(now)
      for (const task of lanes.tasks) {
        expect(task.start).toBeLessThanOrEqual(now)
        if (task.end !== undefined) expect(task.end).toBeLessThanOrEqual(now)
      }

      // Board messages format local clocks from calibrated UTC epochs, identical to UTC ISO posts.
      const boardNaive = deriveSwarmBoardMessages(snapshot, [])
      expect(boardNaive.map((m) => m.at)).toEqual([
        formatLocalClock(t1),
        formatLocalClock(t2),
        formatLocalClock(t3),
      ])

      const isoSnapshot = makeNaiveSnapshot(
        members,
        posts.map((p, idx) => ({
          ...p,
          time: new Date([t1, t2, t3][idx]!).toISOString(),
        })),
        '2026-12-13T18:49:52Z',
      )
      expect(deriveSwarmBoardMessages(isoSnapshot, []).map((m) => m.at)).toEqual(
        boardNaive.map((m) => m.at),
      )
    })

    it('calibrates UTC-8, UTC+5:30, UTC+0, and offset-anchored snapshots identically across timezones', () => {
      const members: SwarmMember[] = [
        makeMember({ name: 'coordinator', state: 'waiting' }),
        makeMember({ name: 'worker', state: 'waiting' }),
      ]
      const now = Date.parse('2026-12-13T18:59:49Z')
      const t1 = Date.UTC(2026, 11, 13, 18, 49, 52)
      const t2 = Date.UTC(2026, 11, 13, 18, 55, 12)

      const cases = [
        {
          label: 'UTC+8 writer',
          createdAt: '2026-12-13T18:49:52Z',
          post1: '2026-12-14 02:49:52',
          post2: '2026-12-14 02:55:12',
          expectedOffset: 8 * HOUR_MS,
        },
        {
          label: 'UTC-8 writer',
          createdAt: '2026-12-13T18:49:52Z',
          post1: '2026-12-13 10:49:52',
          post2: '2026-12-13 10:55:12',
          expectedOffset: -8 * HOUR_MS,
        },
        {
          label: 'UTC+5:30 writer',
          createdAt: '2026-12-13T18:49:52Z',
          post1: '2026-12-14 00:19:52',
          post2: '2026-12-14 00:25:12',
          expectedOffset: 5 * HOUR_MS + 30 * MINUTE_MS,
        },
        {
          label: 'UTC+0 writer',
          createdAt: '2026-12-13T18:49:52Z',
          post1: '2026-12-13 18:49:52',
          post2: '2026-12-13 18:55:12',
          expectedOffset: 0,
        },
        {
          label: 'explicit +08:00 createdAt anchor',
          createdAt: '2026-12-14T02:49:52+08:00',
          post1: '2026-12-14 02:49:52',
          post2: '2026-12-14 02:55:12',
          expectedOffset: 8 * HOUR_MS,
        },
      ]

      for (const tc of cases) {
        const posts: SwarmPost[] = [
          makePost({
            seq: 1,
            agent: 'coordinator',
            kind: 'brief',
            time: tc.post1,
            text: '@worker Run checks',
          }),
          makePost({
            seq: 2,
            agent: 'worker',
            time: tc.post2,
            text: '@coordinator [done] All green',
          }),
        ]
        expect(inferSwarmNaiveOffsetFromCreatedAt(tc.createdAt, posts)).toBe(tc.expectedOffset)
        const snapshot = makeNaiveSnapshot(members, posts, tc.createdAt)
        const lanes = deriveSwarmLanes(snapshot, [], now)
        expect(lanes.tasks.find((t) => t.id === 'p-2')).toMatchObject({
          start: t1,
          end: t2,
        })
        const board = deriveSwarmBoardMessages(snapshot, [])
        expect(board.map((m) => m.at)).toEqual([formatLocalClock(t1), formatLocalClock(t2)])
      }
    })

    it('keeps parseSwarmTimestamp backward-compatible and never shifts explicit UTC strings', () => {
      const ref = Date.UTC(2026, 11, 13, 18, 59, 49)
      const t1 = Date.UTC(2026, 11, 13, 18, 49, 52)
      expect(parseSwarmTimestamp('2026-12-13T18:49:52Z', ref)).toBe(t1)
      expect(parseSwarmTimestamp('2026-12-13T18:49:52Z', ref, 8 * HOUR_MS)).toBe(t1)
      expect(parseSwarmTimestamp('2026-12-14T02:49:52+08:00', ref, -8 * HOUR_MS)).toBe(t1)
      expect(parseSwarmTimestamp('2026-12-14 02:49:52', ref, 8 * HOUR_MS)).toBe(t1)
      expect(parseSwarmTimestamp('2026-12-13 18:49:52', ref, 0)).toBe(t1)
      expect(inferSwarmNaiveOffsetFromCreatedAt(null, [])).toBeNull()
      expect(
        inferSwarmNaiveOffsetFromCreatedAt('2026-12-13 18:49:52', [
          makePost({ seq: 1, agent: 'coordinator', time: '2026-12-14 02:49:52', text: 'hi' }),
        ]),
      ).toBeNull()
    })
  })

  describe('Swarm pane lanes collapse and summary helpers', () => {
    it('resolves default visibility and toggles lanes and board independently', () => {
      expect(DEFAULT_SWARM_PANE_VISIBILITY).toEqual({ lanesOpen: true, boardOpen: false })
      expect(resolveSwarmPaneVisibility(undefined, undefined)).toEqual({
        lanesOpen: true,
        boardOpen: false,
      })
      expect(resolveSwarmPaneVisibility(false, true)).toEqual({
        lanesOpen: false,
        boardOpen: true,
      })

      const boardOpened = toggleSwarmBoardVisibility(DEFAULT_SWARM_PANE_VISIBILITY)
      expect(boardOpened).toEqual({ lanesOpen: true, boardOpen: true })

      const lanesCollapsed = toggleSwarmLanesVisibility(boardOpened)
      expect(lanesCollapsed).toEqual({ lanesOpen: false, boardOpen: true })

      const lanesReopened = toggleSwarmLanesVisibility(lanesCollapsed)
      expect(lanesReopened).toEqual({ lanesOpen: true, boardOpen: true })

      const boardClosed = toggleSwarmBoardVisibility(lanesCollapsed)
      expect(boardClosed).toEqual({ lanesOpen: false, boardOpen: false })
    })

    it('auto-expands lanes for pending approvals and board for show-messages jumps', () => {
      const collapsedLanes = { lanesOpen: false, boardOpen: true }
      expect(revealSwarmApprovalVisibility(collapsedLanes)).toEqual({
        lanesOpen: true,
        boardOpen: true,
      })
      expect(revealSwarmApprovalVisibility({ lanesOpen: true, boardOpen: false })).toEqual({
        lanesOpen: true,
        boardOpen: false,
      })

      const collapsedBoard = { lanesOpen: true, boardOpen: false }
      expect(revealSwarmMessagesVisibility(collapsedBoard)).toEqual({
        lanesOpen: true,
        boardOpen: true,
      })
      expect(revealSwarmMessagesVisibility({ lanesOpen: false, boardOpen: true })).toEqual({
        lanesOpen: false,
        boardOpen: true,
      })
    })

    it('derives collapsed lanes summary for 20+ members across needs, running, and done states', () => {
      const manyMembers: SwarmMember[] = [
        makeMember({ name: 'coordinator', role: 'coordinator', state: 'working' }),
        ...Array.from({ length: 21 }, (_, idx) =>
          makeMember({
            name: `worker-${idx + 1}`,
            role: 'worker',
            state: idx < 4 ? 'working' : 'waiting',
          }),
        ),
      ]
      const posts: SwarmPost[] = [
        makePost({
          seq: 1,
          agent: 'coordinator',
          kind: 'brief',
          time: '2026-12-14T10:00:05Z',
          text: '@worker-1 start shard 1',
        }),
      ]
      const overview = deriveSwarmOverview(manyMembers, posts)
      const snapshot: SwarmSnapshot = {
        swarmId: 'swarm-large',
        title: 'Large Sharded Run',
        status: deriveSwarmStatus(manyMembers, overview, posts.length),
        createdAt: '2026-12-14T10:00:00Z',
        source: 'disk',
        members: manyMembers,
        posts,
        channels: [DEFAULT_SWARM_CHANNEL],
        overview,
      }
      const now = Date.parse('2026-12-14T10:05:00Z')

      const runningLanes = deriveSwarmLanes(snapshot, [], now)
      expect(deriveSwarmLanesCollapsedSummary(runningLanes)).toEqual({
        memberCount: 22,
        workingCount: 5,
        needsYouCount: 0,
        status: 'running',
      })

      const approval: SwarmPendingApproval = {
        memberName: 'worker-1',
        sessionId: 'conv-worker-1',
        entryId: 'entry-1',
        requestId: 'req-1',
        title: 'Approve command',
        ask: 'Run integration checks?',
        requestedAt: Date.parse('2026-12-14T10:04:00Z'),
      }
      const waitingLanes = deriveSwarmLanes(snapshot, [approval], now)
      expect(deriveSwarmLanesCollapsedSummary(waitingLanes)).toEqual({
        memberCount: 22,
        workingCount: 4,
        needsYouCount: 1,
        status: 'needs',
      })

      const idleSnapshot: SwarmSnapshot = {
        ...snapshot,
        members: manyMembers.map((m) => ({ ...m, state: 'waiting' })),
      }
      const idleLanes = deriveSwarmLanes(idleSnapshot, [], now)
      expect(deriveSwarmLanesCollapsedSummary(idleLanes)).toEqual({
        memberCount: 22,
        workingCount: 0,
        needsYouCount: 0,
        status: 'done',
      })
    })
  })

  describe('prior-only post ref resolution (#7176)', () => {
    const at = (h: number, m: number) => Date.UTC(2026, 11, 14, h, m, 0)
    const iso = (h: number, m: number) => new Date(at(h, m)).toISOString()

    function makeRefSnapshot(posts: SwarmPost[]): SwarmSnapshot {
      const members: SwarmMember[] = [
        makeMember({ name: 'coordinator', role: 'coordinator', state: 'waiting' }),
        makeMember({ name: 'api', state: 'waiting' }),
        makeMember({ name: 'web', state: 'waiting' }),
      ]
      const overview = deriveSwarmOverview(members, posts)
      return {
        swarmId: 'swarm-refs-7176',
        title: 'Ticket collision regression',
        status: deriveSwarmStatus(members, overview, posts.length),
        createdAt: iso(10, 0),
        source: 'disk',
        members,
        posts,
        channels: [DEFAULT_SWARM_CHANNEL],
        overview,
      }
    }

    it('keeps recipient, replyTo, handoff, and lane start unchanged when a later post collides with a ticket number', () => {
      const post1 = makePost({
        seq: 1,
        agent: 'api',
        time: iso(10, 1),
        text: 'Checking ticket #3 before rollout.',
      })
      const post2 = makePost({
        seq: 2,
        agent: 'coordinator',
        time: iso(10, 4),
        text: 'Noted, keep tracking.',
      })
      const post3 = makePost({
        seq: 3,
        agent: 'web',
        time: iso(10, 8),
        text: 'Finished layout pass.',
      })

      // Snapshot 1: only post #1 exists -> addressed to coordinator with no replyTo.
      const board1 = deriveSwarmBoardMessages(makeRefSnapshot([post1]), [])
      expect(board1[0]).toMatchObject({ id: '1', from: 'api', to: 'coordinator' })
      expect(board1[0]?.replyTo).toBeUndefined()

      // Snapshot 2: post #2 arrives -> post #1 stays unchanged.
      const board2 = deriveSwarmBoardMessages(makeRefSnapshot([post1, post2]), [])
      expect(board2[0]).toMatchObject({ id: '1', from: 'api', to: 'coordinator' })
      expect(board2[0]?.replyTo).toBeUndefined()

      // Snapshot 3: post #3 by web arrives -> post #1 MUST NOT retroactively link to future #3.
      const snap3 = makeRefSnapshot([post1, post2, post3])
      const board3 = deriveSwarmBoardMessages(snap3, [])
      expect(board3[0]).toMatchObject({ id: '1', from: 'api', to: 'coordinator' })
      expect(board3[0]?.replyTo).toBeUndefined()

      const lanes3 = deriveSwarmLanes(snap3, [], at(10, 10))
      expect(lanes3.tasks.find((t) => t.id === 'p-1')?.handoffTo).toBeUndefined()
      // Unprompted web post at 10:08 starts 1 minute earlier (10:07), not pulled back to 10:01.
      expect(lanes3.tasks.find((t) => t.id === 'p-3')).toMatchObject({
        agentId: 'web',
        start: at(10, 7),
        end: at(10, 8),
      })
    })

    it('still resolves legitimate references to earlier posts, ignores self-references, and preserves question kind', () => {
      const posts: SwarmPost[] = [
        makePost({
          seq: 1,
          agent: 'api',
          time: iso(10, 1),
          text: 'Should we ship ticket #1 or ticket #3?',
        }),
        makePost({
          seq: 2,
          agent: 'coordinator',
          time: iso(10, 4),
          text: 'Compare #3 against #1 first.',
        }),
        makePost({
          seq: 3,
          agent: 'web',
          time: iso(10, 8),
          text: 'Confirmed on #1, ready to merge.',
        }),
        makePost({
          seq: 4,
          agent: 'api',
          time: iso(10, 10),
          text: 'Thanks, merged.',
        }),
        makePost({
          seq: 5,
          agent: 'web',
          time: iso(10, 11),
          text: 'Verified #4 in preview.',
        }),
        makePost({
          seq: 6,
          agent: 'api',
          time: iso(10, 13),
          text: 'Closed out.',
        }),
      ]
      const snap = makeRefSnapshot(posts)
      const board = deriveSwarmBoardMessages(snap, [])

      // Post #1 references self (#1) and future (#3): both ignored, stays ask to coordinator.
      expect(board[0]).toMatchObject({ from: 'api', to: 'coordinator', kind: 'ask' })
      expect(board[0]?.replyTo).toBeUndefined()

      // Post #2 mentions future #3 before prior #1: skips #3 and resolves to prior #1.
      expect(board[1]).toMatchObject({ from: 'coordinator', to: 'api', replyTo: '1' })

      // Post #3 legitimately replies to existing prior post #1 (authored by api).
      expect(board[2]).toMatchObject({ from: 'web', to: 'api', replyTo: '1', kind: 'reply' })

      const lanes = deriveSwarmLanes(snap, [], at(10, 14))
      expect(lanes.tasks.find((t) => t.id === 'p-1')?.handoffTo).toBeUndefined()
      // Post #2 skipped future #3 and resolved prior #1 (api), triggering api's post #4 at 10:04.
      expect(lanes.tasks.find((t) => t.id === 'p-2')?.handoffTo).toBe('p-4')
      expect(lanes.tasks.find((t) => t.id === 'p-4')).toMatchObject({
        agentId: 'api',
        start: at(10, 4),
        end: at(10, 10),
      })
      // Post #5 references prior #4 (api), handing off to api's post #6 starting at 10:11.
      expect(lanes.tasks.find((t) => t.id === 'p-5')?.handoffTo).toBe('p-6')
      expect(lanes.tasks.find((t) => t.id === 'p-6')).toMatchObject({
        agentId: 'api',
        start: at(10, 11),
        end: at(10, 13),
      })
    })
  })

  describe('channel mention resolution across board, filtering, and lanes (#7177)', () => {
    const at = (h: number, m: number) => Date.UTC(2026, 11, 14, h, m, 0)
    const iso = (h: number, m: number) => new Date(at(h, m)).toISOString()

    function makeChannelSnapshot(members: SwarmMember[], posts: SwarmPost[]): SwarmSnapshot {
      const overview = deriveSwarmOverview(members, posts)
      return {
        swarmId: 'swarm-ch-7177',
        title: 'Channel mentions',
        status: deriveSwarmStatus(members, overview, posts.length),
        createdAt: iso(10, 0),
        source: 'disk',
        members,
        posts,
        channels: [DEFAULT_SWARM_CHANNEL, 'ui', 'backend'],
        overview,
      }
    }

    it('displays target channel on the board and resolves subscribed members for filtering and lanes', () => {
      const members: SwarmMember[] = [
        makeMember({ name: 'coordinator', role: 'coordinator', state: 'waiting' }),
        makeMember({ name: 'api', state: 'waiting', channels: [DEFAULT_SWARM_CHANNEL] }),
        makeMember({
          name: 'web',
          state: 'working',
          channels: [DEFAULT_SWARM_CHANNEL, 'ui'],
          summary: 'Reviewing layout',
        }),
      ]
      const channelPost = makePost({
        seq: 1,
        agent: 'api',
        time: iso(10, 6),
        text: '@#ui Please review layout.',
      })
      const directPost = makePost({
        seq: 1,
        agent: 'api',
        time: iso(10, 6),
        text: '@web Please review layout.',
      })

      const channelSnap = makeChannelSnapshot(members, [channelPost])
      const directSnap = makeChannelSnapshot(members, [directPost])

      const channelBoard = deriveSwarmBoardMessages(channelSnap, [])
      expect(channelBoard[0]).toMatchObject({
        from: 'api',
        to: '#ui',
        audience: ['web'],
      })
      expect(swarmBoardMessageInvolvesMember(channelBoard[0]!, 'web')).toBe(true)
      expect(swarmBoardMessageInvolvesMember(channelBoard[0]!, 'api')).toBe(true)
      expect(swarmBoardMessageInvolvesMember(channelBoard[0]!, 'coordinator')).toBe(false)

      const channelLanes = deriveSwarmLanes(channelSnap, [], at(10, 10))
      const directLanes = deriveSwarmLanes(directSnap, [], at(10, 10))

      // Running start time and handoff match direct @web mention (10:06, not 10:00 createdAt fallback).
      expect(channelLanes.tasks.find((t) => t.id === 'run-web')).toMatchObject({
        agentId: 'web',
        status: 'running',
        start: at(10, 6),
      })
      expect(channelLanes.tasks.find((t) => t.id === 'p-1')?.handoffTo).toBe('run-web')
      expect(channelLanes.tasks.find((t) => t.id === 'run-web')?.start).toBe(
        directLanes.tasks.find((t) => t.id === 'run-web')?.start,
      )
      expect(channelLanes.tasks.find((t) => t.id === 'p-1')?.handoffTo).toBe(
        directLanes.tasks.find((t) => t.id === 'p-1')?.handoffTo,
      )
    })

    it('handles multi-subscriber channels, author self-exclusion, empty channels, mixed mentions, and normalization', () => {
      expect(normalizeSwarmChannel(' #UI ')).toBe('ui')
      expect(
        swarmPostMentionsMember({ agent: 'api', mentions: ['#ui'] }, 'web', ['general', '#UI']),
      ).toBe(true)
      expect(
        swarmPostMentionsMember({ agent: 'web', mentions: ['#ui'] }, 'web', ['general', 'ui']),
      ).toBe(false)

      const members: SwarmMember[] = [
        makeMember({ name: 'coordinator', role: 'coordinator', state: 'waiting' }),
        makeMember({ name: 'api', state: 'waiting', channels: [DEFAULT_SWARM_CHANNEL, 'ui'] }),
        makeMember({ name: 'web', state: 'working', channels: [DEFAULT_SWARM_CHANNEL, '#UI'] }),
        makeMember({ name: 'design', state: 'working', channels: [DEFAULT_SWARM_CHANNEL, 'ui'] }),
        makeMember({ name: 'qa', state: 'waiting', channels: [DEFAULT_SWARM_CHANNEL] }),
        makeMember({
          name: 'ghost',
          state: 'killed',
          channels: [DEFAULT_SWARM_CHANNEL, 'ui'],
          lastPostSeq: 0,
        }),
      ]
      const posts: SwarmPost[] = [
        makePost({
          seq: 1,
          agent: 'api',
          time: iso(10, 6),
          text: '@#ui @qa Check responsive layout.',
        }),
        makePost({
          seq: 2,
          agent: 'api',
          time: iso(10, 7),
          text: '@#empty Anyone listening here?',
        }),
        makePost({
          seq: 3,
          agent: 'api',
          time: iso(10, 8),
          text: '@#ui @all Sync everyone.',
        }),
      ]
      const snap = makeChannelSnapshot(members, posts)
      const board = deriveSwarmBoardMessages(snap, [])

      // Mixed @#ui + @qa: displays ['#ui', 'qa'], excludes author api and unposted killed ghost.
      expect(board[0]).toMatchObject({
        from: 'api',
        to: ['#ui', 'qa'],
        audience: ['web', 'design', 'qa'],
      })
      expect(swarmBoardMessageInvolvesMember(board[0]!, 'web')).toBe(true)
      expect(swarmBoardMessageInvolvesMember(board[0]!, 'design')).toBe(true)
      expect(swarmBoardMessageInvolvesMember(board[0]!, 'qa')).toBe(true)
      expect(swarmBoardMessageInvolvesMember(board[0]!, 'coordinator')).toBe(false)

      // Empty channel still displays '#empty' and does not fall back to coordinator.
      expect(board[1]).toMatchObject({ from: 'api', to: '#empty' })
      expect(board[1]?.audience).toBeUndefined()
      expect(swarmBoardMessageInvolvesMember(board[1]!, 'coordinator')).toBe(false)

      // @all overrides channel list to broadcast 'all'.
      expect(board[2]).toMatchObject({ from: 'api', to: 'all' })
      expect(board[2]?.audience).toBeUndefined()

      // Handoffs fan out to both live ui subscribers (web and design), not killed unposted ghost.
      const lanes = deriveSwarmLanes(snap, [], at(10, 10))
      expect(lanes.tasks.find((t) => t.id === 'p-1')?.handoffTo).toEqual(['run-web', 'run-design'])
    })
  })

  describe('board focus validation after member removal (#7178)', () => {
    const at = (h: number, m: number) => Date.UTC(2026, 11, 14, h, m, 0)
    const iso = (h: number, m: number) => new Date(at(h, m)).toISOString()

    function makeFocusSnapshot(members: SwarmMember[], posts: SwarmPost[]): SwarmSnapshot {
      const overview = deriveSwarmOverview(members, posts)
      return {
        swarmId: 'swarm-focus-7178',
        title: 'Focus validation',
        status: deriveSwarmStatus(members, overview, posts.length),
        createdAt: iso(10, 0),
        source: 'disk',
        members,
        posts,
        channels: [DEFAULT_SWARM_CHANNEL],
        overview,
      }
    }

    it('clears focus back to Everyone when an unposted removed member disappears, even if others mentioned it', () => {
      const posts: SwarmPost[] = [
        makePost({ seq: 1, agent: 'coordinator', time: iso(10, 1), text: '@web Check header.' }),
        makePost({ seq: 2, agent: 'api', time: iso(10, 2), text: '@coordinator API ready.' }),
        makePost({ seq: 3, agent: 'coordinator', time: iso(10, 3), text: '@api Proceed.' }),
      ]
      const beforeRemoval = makeFocusSnapshot(
        [
          makeMember({ name: 'coordinator', role: 'coordinator', state: 'waiting' }),
          makeMember({ name: 'api', state: 'working' }),
          makeMember({ name: 'web', state: 'waiting', lastPostSeq: 0 }),
        ],
        posts,
      )
      const afterRemoval = makeFocusSnapshot(
        [
          makeMember({ name: 'coordinator', role: 'coordinator', state: 'waiting' }),
          makeMember({ name: 'api', state: 'working' }),
          makeMember({ name: 'web', state: 'killed', lastPostSeq: 0 }),
        ],
        posts,
      )

      const lanesBefore = deriveSwarmLanes(beforeRemoval, [], at(10, 5))
      const boardBefore = deriveSwarmBoardMessages(beforeRemoval, [])
      expect(resolveSwarmFocus('web', lanesBefore.agents, boardBefore)).toBe('web')

      const lanesAfter = deriveSwarmLanes(afterRemoval, [], at(10, 5))
      const boardAfter = deriveSwarmBoardMessages(afterRemoval, [])
      expect(deriveSwarmFilterableFocusIds(lanesAfter.agents, boardAfter)).toEqual([
        'coordinator',
        'api',
      ])
      expect(resolveSwarmFocus('web', lanesAfter.agents, boardAfter)).toBeNull()
    })

    it('preserves focus when a removed member has historical posts, pending approvals, or when focusing you', () => {
      const postsWithWeb: SwarmPost[] = [
        makePost({ seq: 1, agent: 'web', time: iso(10, 1), text: '@coordinator Audited CSS.' }),
        makePost({ seq: 2, agent: 'api', time: iso(10, 2), text: '@you Approve deploy?' }),
      ]
      const removedPostedSnap = makeFocusSnapshot(
        [
          makeMember({ name: 'coordinator', role: 'coordinator', state: 'waiting' }),
          makeMember({ name: 'api', state: 'working' }),
          makeMember({ name: 'web', state: 'killed', lastPostSeq: 1 }),
        ],
        postsWithWeb,
      )

      const lanesPosted = deriveSwarmLanes(removedPostedSnap, [], at(10, 5))
      const boardPosted = deriveSwarmBoardMessages(removedPostedSnap, [])
      expect(deriveSwarmFilterableFocusIds(lanesPosted.agents, boardPosted)).toEqual([
        'coordinator',
        'api',
        'web',
        'you',
      ])
      expect(resolveSwarmFocus('web', lanesPosted.agents, boardPosted)).toBe('web')
      expect(resolveSwarmFocus('you', lanesPosted.agents, boardPosted)).toBe('you')

      // Unposted killed member with an active pending approval keeps its lane and filter tab.
      const unpostedApprovalSnap = makeFocusSnapshot(
        [
          makeMember({ name: 'coordinator', role: 'coordinator', state: 'waiting' }),
          makeMember({ name: 'web', state: 'killed', lastPostSeq: 0 }),
        ],
        [],
      )
      const approval: SwarmPendingApproval = {
        memberName: 'web',
        sessionId: 'sess-web',
        entryId: 'entry-1',
        requestId: 'req-1',
        title: 'Run command',
        requestedAt: at(10, 2),
      }
      const lanesApproval = deriveSwarmLanes(unpostedApprovalSnap, [approval], at(10, 5))
      const boardApproval = deriveSwarmBoardMessages(unpostedApprovalSnap, [approval])
      expect(resolveSwarmFocus('web', lanesApproval.agents, boardApproval)).toBe('web')

      // Once the approval clears, focus resets to Everyone.
      const lanesCleared = deriveSwarmLanes(unpostedApprovalSnap, [], at(10, 5))
      const boardCleared = deriveSwarmBoardMessages(unpostedApprovalSnap, [])
      expect(resolveSwarmFocus('web', lanesCleared.agents, boardCleared)).toBeNull()
    })
  })
})
