import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SwarmSnapshot } from '@shared/swarm'
import {
  AgySwarm,
  agySwarmDir,
  parseAgySwarmBoardJsonl,
  readAgySwarmFromDisk,
  stripAgySwarmDeadHint,
} from './agy-swarm'

let tempHome: string

beforeEach(async () => {
  tempHome = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-swarm-'))
})

afterEach(async () => {
  await rm(tempHome, { recursive: true, force: true })
})

async function setupSwarmDir(
  coordinatorId: string,
  appDataDir = 'antigravity-cli',
): Promise<string> {
  const dir = agySwarmDir(coordinatorId, tempHome, appDataDir)!
  await mkdir(dir, { recursive: true })
  return dir
}

describe('agy-swarm 只读观测与降级引擎', () => {
  describe('路径安全校验与 JSONL 容错解析', () => {
    it('拒绝非法 sessionId 或 appDataDir，防止路径穿越', () => {
      expect(agySwarmDir('../evil', tempHome)).toBeNull()
      expect(agySwarmDir('coord-1', tempHome, '../etc')).toBeNull()
      expect(agySwarmDir('coord-1', tempHome, 'antigravity-cli')).toBe(
        path.join(
          tempHome,
          '.gemini',
          'antigravity-cli',
          'brain',
          'coord-1',
          '.system_generated',
          'swarm',
        ),
      )
    })

    it('逐行容错解析 board.jsonl，跳过半写行与损坏尾行且保留正确顺序', () => {
      const content = [
        '{"seq":1,"agent":"coordinator","text":"@echo 请检查 #2","time":"2026-12-08 11:57:36","kind":"brief"}',
        '{"seq":2,"agent":"echo","text":"@coordinator [done] 完成","time":"2026-12-08 11:57:38","channel":"backend"}',
        '{"seq":3,"agent":"echo","text":"半写行没有闭合',
        'not json at all',
        '{"seq":0,"agent":"bad","text":"seq=0 非法"}',
      ].join('\n')

      const posts = parseAgySwarmBoardJsonl(content)
      expect(posts).toHaveLength(2)
      expect(posts[0]).toMatchObject({
        seq: 1,
        agent: 'coordinator',
        kind: 'brief',
        channel: 'general',
        mentions: ['echo'],
        refs: [2],
      })
      expect(posts[1]).toMatchObject({
        seq: 2,
        agent: 'echo',
        kind: 'done',
        channel: 'backend',
        mentions: ['coordinator'],
        refs: [],
      })
    })
  })

  describe('磁盘只读解析（含真实 agy 1.5.26 schema 与可选 plan.json）', () => {
    it('准确解析 swarm.json / members.json / board.jsonl / plan.json 并映射 sessionId 与运行态', async () => {
      const coordId = 'fe4bd57c-54cc-4fef-a944-d37d957e885d'
      const workerConv = '77217680-05ec-4ac8-8071-8d616f962b1b'
      const pausedConv = '88217680-05ec-4ac8-8071-8d616f962b1c'
      const killedConv = '99217680-05ec-4ac8-8071-8d616f962b1d'
      const dir = await setupSwarmDir(coordId)

      await writeFile(
        path.join(dir, 'swarm.json'),
        JSON.stringify({
          version: 1,
          backend: 'local',
          swarm_id: coordId,
          created_at: '2026-12-08T19:57:34Z',
        }),
      )
      await writeFile(
        path.join(dir, 'members.json'),
        JSON.stringify({
          title: 'Smoke Test',
          members: {
            coordinator: {
              conversation_id: coordId,
              role: 'coordinator',
              desired_state: 'RUNNING',
              applied_model: 'gemini-4-neon',
              workspace_mode: 'inherit',
              phase: 'RUNNING',
              wait_since: 2,
              last_read_seq: 2,
              killed: false,
            },
            echo: {
              conversation_id: workerConv,
              role: 'worker',
              desired_state: 'RUNNING',
              model: 'gemini-4-hydrogen-low',
              applied_model: 'gemini-4-hydrogen-low',
              workspace_mode: 'share',
              phase: 'RUNNING',
              wait_since: 2,
              last_read_seq: 2,
              killed: false,
              channels: ['general', 'ui'],
            },
            'ui-verifier': {
              conversation_id: pausedConv,
              role: 'worker',
              desired_state: 'RUNNING',
              model: 'gemini-4-neon',
              workspace_mode: 'branch',
              phase: 'QUOTA_PAUSED',
              wait_since: 1,
              last_read_seq: 1,
              killed: false,
            },
            old_worker: {
              conversation_id: killedConv,
              role: 'worker',
              desired_state: 'STOPPED',
              model: 'gemini-4-neon',
              workspace_mode: 'inherit',
              phase: 'STOPPED',
              killed: true,
            },
          },
        }),
      )
      await writeFile(
        path.join(dir, 'board.jsonl'),
        [
          JSON.stringify({
            seq: 1,
            agent: 'coordinator',
            text: '@echo Reply hello to @coordinator',
            time: '2026-12-08 11:57:36',
            kind: 'brief',
          }),
          JSON.stringify({
            seq: 2,
            agent: 'echo',
            text: '@coordinator [done] hello',
            time: '2026-12-08 11:57:38',
          }),
        ].join('\n'),
      )
      await writeFile(
        path.join(dir, 'plan.json'),
        JSON.stringify({
          goal: { title: 'Verify swarm core', line: 'Read disk state safely.' },
          tasks: { echo: 'Respond with done', 'ui-verifier': 'Verify UI output' },
          threads: [
            {
              id: 't-main',
              title: 'Core verification',
              goal: 'Check end-to-end flow',
              tasks: ['echo', 'ui-verifier'],
            },
          ],
        }),
      )

      const snapshot = await readAgySwarmFromDisk(coordId, {
        home: tempHome,
        sessionIdFor: (conv) =>
          conv === workerConv ? 'kettu-worker-1' : conv === coordId ? 'kettu-coord' : null,
        memberRuntimeState: (conv) => {
          if (conv === coordId) return { running: true }
          if (conv === workerConv) return { running: false }
          return null
        },
      })

      expect(snapshot).not.toBeNull()
      expect(snapshot!.source).toBe('disk')
      expect(snapshot!.title).toBe('Smoke Test')
      expect(snapshot!.status).toBe('active')
      expect(snapshot!.createdAt).toBe('2026-12-08T19:57:34Z')
      expect(snapshot!.channels).toEqual(['general', 'ui'])
      expect(snapshot!.overview).toMatchObject({
        goal: 'Verify swarm core — Read disk state safely.',
        doneCount: 1,
        totalCount: 2,
      })

      const byName = new Map(snapshot!.members.map((m) => [m.name, m]))
      expect(byName.get('coordinator')).toMatchObject({
        sessionId: 'kettu-coord',
        role: 'coordinator',
        state: 'working',
        model: 'gemini-4-neon',
      })
      expect(byName.get('echo')).toMatchObject({
        sessionId: 'kettu-worker-1',
        role: 'worker',
        state: 'waiting',
        workspaceMode: 'share',
        lastPostSeq: 2,
        summary: 'Respond with done',
      })
      expect(byName.get('ui-verifier')).toMatchObject({
        role: 'verifier',
        state: 'waiting',
        quotaPaused: true,
        workspaceMode: 'branch',
      })
      expect(byName.get('old_worker')).toMatchObject({
        state: 'killed',
      })
    })
  })

  describe('watcher 实时监听与无盘 ACP 降级', () => {
    it('目录尚不存在时先用 ACP 工具调用合成 acp_fallback，随后磁盘出现时无缝切换为 disk', async () => {
      const coordId = 'coord-fallback-1'
      const received: SwarmSnapshot[] = []
      const engine = new AgySwarm({
        home: tempHome,
        debounceMs: 30,
        pollMs: 80,
        onSnapshot: (_id, snap) => received.push(snap),
      })

      try {
        engine.onPromptStart(coordId)
        engine.noted(
          coordId,
          {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-title',
            name: 'swarm',
            rawInput: { action: 'title', title: 'Refactor Auth' },
          } as unknown as acp.SessionUpdate,
          false,
        )
        engine.noted(
          coordId,
          {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-add',
            name: 'swarm',
            rawInput: {
              action: 'add',
              name: 'worker',
              brief: 'Implement OAuth handler',
              model: 'gemini-4-neon',
              workspace: 'share',
              tasks: ['backend', 'tests'],
            },
          } as unknown as acp.SessionUpdate,
          false,
        )
        engine.noted(
          coordId,
          {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-post',
            name: 'post_message',
            rawInput: { text: '@worker-1 注意保留兼容性', channel: 'auth' },
          } as unknown as acp.SessionUpdate,
          false,
        )

        await vi.waitFor(
          () => expect(received.some((snap) => snap.source === 'acp_fallback')).toBe(true),
          { timeout: 2_000 },
        )
        const fb = received.at(-1)!
        expect(fb.source).toBe('acp_fallback')
        expect(fb.title).toBe('Refactor Auth')
        expect(fb.members.map((m) => m.name)).toEqual(['coordinator', 'worker-1', 'worker-2'])
        expect(fb.posts.length).toBe(3)
        expect(fb.channels).toContain('auth')

        // 模拟 agy 落盘真实文件后，自动切为权威 disk 快照并由 watcher 响应后续更新。
        const dir = await setupSwarmDir(coordId)
        await writeFile(
          path.join(dir, 'members.json'),
          JSON.stringify({
            title: 'Refactor Auth (Disk)',
            members: {
              coordinator: {
                conversation_id: coordId,
                role: 'coordinator',
                phase: 'RUNNING',
                killed: false,
              },
              'worker-1': {
                conversation_id: 'w-1',
                role: 'worker',
                phase: 'RUNNING',
                killed: false,
              },
            },
          }),
        )
        await writeFile(
          path.join(dir, 'board.jsonl'),
          JSON.stringify({
            seq: 1,
            agent: 'coordinator',
            text: '@worker-1 start',
            time: '12:00',
            kind: 'brief',
          }),
        )

        await vi.waitFor(() => expect(received.some((snap) => snap.source === 'disk')).toBe(true), {
          timeout: 2_000,
        })
        expect(received.at(-1)!.title).toBe('Refactor Auth (Disk)')

        // 追加新帖子，fs.watch 应节流触发增量刷新。
        await writeFile(
          path.join(dir, 'board.jsonl'),
          [
            JSON.stringify({
              seq: 1,
              agent: 'coordinator',
              text: '@worker-1 start',
              time: '12:00',
              kind: 'brief',
            }),
            JSON.stringify({
              seq: 2,
              agent: 'worker-1',
              text: '@coordinator [done] finished',
              time: '12:01',
            }),
          ].join('\n'),
        )
        await vi.waitFor(() => expect(received.at(-1)?.posts.length).toBe(2), { timeout: 2_000 })
        expect(received.at(-1)!.posts[1]!.kind).toBe('done')
      } finally {
        engine.stop()
      }
    })
  })

  describe('stripAgySwarmDeadHint CLI 死文案剥离', () => {
    it('精准剥离独立行与尾段 CLI 死文案及其轻微变体', () => {
      const sample1 = [
        'Swarm 已启动，共派发 2 名成员并行处理。',
        '',
        'Run /swarm board (default shortcut alt+s) to open the live board.',
      ].join('\n')
      expect(stripAgySwarmDeadHint(sample1)).toEqual({
        text: 'Swarm 已启动，共派发 2 名成员并行处理。',
        stripped: true,
      })

      const sample2 = '一切就绪。Use `/swarm board` (shortcut `alt+s`) to view the swarm board.'
      expect(stripAgySwarmDeadHint(sample2)).toEqual({
        text: '一切就绪。',
        stripped: true,
      })

      const sample3 = '已更新。\n> *Press `alt+s` to open the live board.*'
      expect(stripAgySwarmDeadHint(sample3)).toEqual({
        text: '已更新。',
        stripped: true,
      })
    })

    it('剥离无法在 Kettu 打开的 sidecar:// swarm board 链接，但绝不误删代码块或正常文本', () => {
      const withSidecar = [
        '任务已派发。',
        '[Open Swarm Board](sidecar://swarm/12345)',
        '详见 sidecar://board/live',
      ].join('\n')
      expect(stripAgySwarmDeadHint(withSidecar)).toEqual({
        text: '任务已派发。',
        stripped: true,
      })

      const withCodeFence = [
        '以下是 CLI 原始提示示例：',
        '```text',
        'Run /swarm board (default shortcut alt+s) to open the live board.',
        '[Open](sidecar://swarm/123)',
        '```',
        '正文不受影响。',
      ].join('\n')
      expect(stripAgySwarmDeadHint(withCodeFence)).toEqual({
        text: withCodeFence,
        stripped: false,
      })

      const normal = '正常回复，提到 Swarm 协同与 /swarm 用法说明，但不含死文案。'
      expect(stripAgySwarmDeadHint(normal)).toEqual({
        text: normal,
        stripped: false,
      })
    })
  })
})
