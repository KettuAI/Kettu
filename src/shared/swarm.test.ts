import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SWARM_CHANNEL,
  deriveSwarmBadgeSummary,
  deriveSwarmOverview,
  deriveSwarmStatus,
  inferSwarmMemberRole,
  inferSwarmPostKind,
  inferSwarmWorkerRole,
  isSwarmMemberInfo,
  isSwarmSnapshot,
  normalizeSwarmWorkspaceMode,
  parseSwarmMentions,
  parseSwarmRefs,
  type SwarmMember,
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
  })
})
