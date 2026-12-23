import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  deriveSwarmBoardMessages,
  deriveSwarmLanes,
  swarmBoardMessageInvolvesMember,
  type SwarmSnapshot,
} from '@shared/swarm'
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
      expect(snapshot!.posts.map((p) => p.time)).toEqual([
        '2026-12-08T19:57:36.000Z',
        '2026-12-08T19:57:38.000Z',
      ])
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

    it('resolves waiting workers from phase WAITING or unanswered wait_since even when subagent runtime reports stale running (#5773)', async () => {
      const coordId = 'coord-waiting-5773'
      const verifierConv = 'worker-verifier-5773'
      const sleeperConv = 'worker-sleeper-5773'
      const wokenConv = 'worker-woken-5773'
      const dmConv = 'worker-dm-5773'
      const dir = await setupSwarmDir(coordId)

      await writeFile(
        path.join(dir, 'swarm.json'),
        JSON.stringify({ version: 1, swarm_id: coordId, created_at: '2026-12-14T05:00:00Z' }),
      )
      await writeFile(
        path.join(dir, 'members.json'),
        JSON.stringify({
          title: 'Waiting Resolution',
          members: {
            coordinator: {
              conversation_id: coordId,
              role: 'coordinator',
              phase: 'RUNNING',
              wait_since: 43,
              last_read_seq: 43,
              killed: false,
            },
            verifier: {
              conversation_id: verifierConv,
              role: 'worker',
              phase: 'WAITING',
              wait_since: 42,
              last_read_seq: 42,
              killed: false,
            },
            sleeper: {
              conversation_id: sleeperConv,
              role: 'worker',
              phase: 'RUNNING',
              wait_since: 42,
              last_read_seq: 42,
              killed: false,
            },
            woken: {
              conversation_id: wokenConv,
              role: 'worker',
              phase: 'RUNNING',
              wait_since: 42,
              last_read_seq: 42,
              killed: false,
            },
            dm_target: {
              conversation_id: dmConv,
              role: 'worker',
              phase: 'WAITING',
              wait_since: 42,
              last_read_seq: 42,
              killed: false,
            },
          },
        }),
      )
      await writeFile(
        path.join(dir, 'board.jsonl'),
        [
          JSON.stringify({
            seq: 42,
            agent: 'verifier',
            text: '@coordinator [done] Verified build',
            time: '2026-12-14T05:31:02Z',
          }),
          JSON.stringify({
            seq: 43,
            agent: 'coordinator',
            text: '@woken please address the review comment',
            time: '2026-12-14T05:35:00Z',
          }),
        ].join('\n'),
      )

      const snapshot = await readAgySwarmFromDisk(coordId, {
        home: tempHome,
        memberRuntimeState: (conv) => {
          if (conv === coordId) return { running: false }
          if (conv === dmConv) return { running: true, directPrompting: true }
          // Simulate stale SQLite CASCADE_RUN_STATUS_RUNNING on all workers.
          return { running: true }
        },
      })

      expect(snapshot).not.toBeNull()
      const byName = new Map(snapshot!.members.map((m) => [m.name, m]))
      // phase: WAITING overrides stale non-direct runtime.running.
      expect(byName.get('verifier')?.state).toBe('waiting')
      // wait_since: 42 stays waiting even after post #43 that only mentions @woken.
      expect(byName.get('sleeper')?.state).toBe('waiting')
      // Post #43 (> wait_since 42) mentions @woken, so woken is working.
      expect(byName.get('woken')?.state).toBe('working')
      // Direct DM prompt from Kettu overrides disk WAITING while the prompt is in flight.
      expect(byName.get('dm_target')?.state).toBe('working')
    })

    it('treats wake_mode="working" as actively working even when wait_since equals latestBoardSeq, while preserving wake_mode="mentions" waiting (#6671)', async () => {
      const coordId = 'coord-wake-mode-6671'
      const activeConv = 'worker-active-6671'
      const sleepingConv = 'worker-sleeping-6671'
      const idleRuntimeConv = 'worker-replayed-6671'
      const dir = await setupSwarmDir(coordId)

      await writeFile(
        path.join(dir, 'swarm.json'),
        JSON.stringify({ version: 1, swarm_id: coordId, created_at: '2026-12-17T04:00:00Z' }),
      )
      await writeFile(
        path.join(dir, 'members.json'),
        JSON.stringify({
          title: 'Wake Mode Classification',
          members: {
            coordinator: {
              conversation_id: coordId,
              role: 'coordinator',
              desired_state: 'RUNNING',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              wait_since: 36,
              last_read_seq: 36,
              killed: false,
            },
            'worker-a': {
              conversation_id: activeConv,
              role: 'worker',
              desired_state: 'RUNNING',
              phase: 'RUNNING',
              wake_mode: 'working',
              wait_since: 36,
              last_read_seq: 36,
              last_nudged_seq: 36,
              killed: false,
            },
            'worker-b': {
              conversation_id: sleepingConv,
              role: 'worker',
              desired_state: 'RUNNING',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              wait_since: 36,
              last_read_seq: 36,
              last_nudged_seq: 36,
              killed: false,
            },
            'worker-c': {
              conversation_id: idleRuntimeConv,
              role: 'worker',
              desired_state: 'RUNNING',
              phase: 'RUNNING',
              wake_mode: 'working',
              wait_since: 36,
              last_read_seq: 36,
              killed: false,
            },
          },
        }),
      )
      await writeFile(
        path.join(dir, 'board.jsonl'),
        [
          JSON.stringify({
            seq: 35,
            agent: 'coordinator',
            text: '@worker-a implement the fix',
            time: '2026-12-17T04:01:00Z',
            kind: 'brief',
          }),
          JSON.stringify({
            seq: 36,
            agent: 'coordinator',
            text: '@worker-b standby for review',
            time: '2026-12-17T04:01:01Z',
            kind: 'brief',
          }),
        ].join('\n'),
      )

      const withRuntime = await readAgySwarmFromDisk(coordId, {
        home: tempHome,
        memberRuntimeState: (conv) => {
          if (conv === coordId) return { running: false }
          if (conv === activeConv) return { running: true }
          // Sleeping worker simulates stale SQLite CASCADE_RUN_STATUS_RUNNING.
          if (conv === sleepingConv) return { running: true }
          // Replayed/stopped runtime stays waiting in the UI snapshot despite stale disk wake_mode.
          if (conv === idleRuntimeConv) return { running: false }
          return null
        },
      })

      expect(withRuntime).not.toBeNull()
      const byNameWithRuntime = new Map(withRuntime!.members.map((m) => [m.name, m]))
      expect(byNameWithRuntime.get('worker-a')?.state).toBe('working')
      expect(byNameWithRuntime.get('worker-b')?.state).toBe('waiting')
      expect(byNameWithRuntime.get('worker-c')?.state).toBe('waiting')

      // Without runtime state, disk wake_mode="working" still resolves as working while
      // wake_mode="mentions" at latestBoardSeq remains waiting.
      const diskOnly = await readAgySwarmFromDisk(coordId, { home: tempHome })
      expect(diskOnly).not.toBeNull()
      const byNameDiskOnly = new Map(diskOnly!.members.map((m) => [m.name, m]))
      expect(byNameDiskOnly.get('worker-a')?.state).toBe('working')
      expect(byNameDiskOnly.get('worker-b')?.state).toBe('waiting')
      expect(byNameDiskOnly.get('worker-c')?.state).toBe('working')
    })

    it('tracks disk member states independently of runtime feedback and fires onMemberDiskWake on waiting->working transition (#6671)', async () => {
      const coordId = 'coord-disk-wake-6671'
      const workerConv = 'worker-disk-wake-6671'
      const dir = await setupSwarmDir(coordId)

      await writeFile(
        path.join(dir, 'swarm.json'),
        JSON.stringify({ version: 1, swarm_id: coordId, created_at: '2026-12-17T04:10:00Z' }),
      )
      await writeFile(
        path.join(dir, 'board.jsonl'),
        JSON.stringify({
          seq: 10,
          agent: 'coordinator',
          text: '@builder run checks',
          time: '2026-12-17T04:10:01Z',
          kind: 'brief',
        }),
      )
      await writeFile(
        path.join(dir, 'members.json'),
        JSON.stringify({
          title: 'Disk Wake',
          members: {
            coordinator: { conversation_id: coordId, role: 'coordinator', phase: 'RUNNING' },
            builder: {
              conversation_id: workerConv,
              role: 'worker',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              wait_since: 10,
              killed: false,
            },
          },
        }),
      )

      const woken: string[][] = []
      const engine = new AgySwarm({
        home: tempHome,
        debounceMs: 20,
        pollMs: 5_000,
        memberRuntimeState: () => ({ running: false }),
        onSnapshot: () => {},
        onMemberDiskWake: (_coord, ids) => woken.push([...ids]),
      })

      try {
        await engine.refresh(coordId)
        expect(engine.diskMemberStateOf(coordId, workerConv, 'builder')).toBe('waiting')
        expect(woken).toEqual([])

        // Worker wakes on disk while subagent runtime still reports running: false.
        // Renamed into place, so a read the watcher starts never sees a half-written file.
        await writeFile(
          path.join(tempHome, 'members.next.json'),
          JSON.stringify({
            title: 'Disk Wake',
            members: {
              coordinator: { conversation_id: coordId, role: 'coordinator', phase: 'RUNNING' },
              builder: {
                conversation_id: workerConv,
                role: 'worker',
                phase: 'RUNNING',
                wake_mode: 'working',
                wait_since: 10,
                killed: false,
              },
            },
          }),
        )
        await rename(path.join(tempHome, 'members.next.json'), path.join(dir, 'members.json'))
        await engine.refresh(coordId)
        expect(engine.diskMemberStateOf(coordId, workerConv, 'builder')).toBe('working')
        expect(woken).toEqual([[workerConv]])

        // Repeated refresh while still working does not re-fire onMemberDiskWake.
        await engine.refresh(coordId)
        expect(woken).toEqual([[workerConv]])
      } finally {
        engine.stop()
      }
    })

    describe('refresh while another read is in progress', () => {
      const coordId = 'coord-refresh-overlap'
      const workerConv = 'worker-refresh-overlap'
      const membersJson = (phase: string): string =>
        JSON.stringify({
          members: {
            coordinator: { conversation_id: coordId, role: 'coordinator', phase: 'RUNNING' },
            builder: { conversation_id: workerConv, role: 'worker', phase },
          },
        })

      /**
       * Runs `onRead` with the number of each read at a fixed point: its files are already read and
       * its result is not applied yet. Watcher reads are debounced out of the test.
       */
      const engineWith = (
        onRead: (read: number) => void,
        appDataDirOf?: () => string,
      ): { engine: AgySwarm; snapshots: SwarmSnapshot[]; reads: () => number } => {
        const snapshots: SwarmSnapshot[] = []
        let reads = 0
        const engine = new AgySwarm({
          home: tempHome,
          debounceMs: 60_000,
          pollMs: 60_000,
          appDataDirOf,
          memberRuntimeState: (conversationId) => {
            if (conversationId === coordId) onRead(++reads)
            return null
          },
          onSnapshot: (_id, snapshot) => snapshots.push(snapshot),
        })
        return { engine, snapshots, reads: () => reads }
      }

      it('resolves with what is on disk at the call, in one more read for all callers', async () => {
        const dir = await setupSwarmDir(coordId)
        await writeFile(path.join(dir, 'members.json'), membersJson('WAITING'))
        const overlapping: Promise<SwarmSnapshot | null>[] = []
        const { engine, reads } = engineWith((read) => {
          if (read !== 1) return
          writeFileSync(path.join(dir, 'members.json'), membersJson('RUNNING'))
          overlapping.push(engine.refresh(coordId), engine.refresh(coordId))
        })
        try {
          const first = await engine.refresh(coordId)
          expect(first?.members.find((m) => m.name === 'builder')?.state).toBe('waiting')
          expect(overlapping).toHaveLength(2)
          for (const snapshot of await Promise.all(overlapping)) {
            expect(snapshot?.members.find((m) => m.name === 'builder')?.state).toBe('working')
          }
          expect(engine.diskMemberStateOf(coordId, workerConv)).toBe('working')
          expect(reads()).toBe(2)
        } finally {
          engine.stop()
        }
      })

      it.each(['stop', 'forget'] as const)(
        'settles a waiting refresh without reading or emitting after %s()',
        async (end) => {
          const dir = await setupSwarmDir(coordId)
          await writeFile(path.join(dir, 'members.json'), membersJson('WAITING'))
          let overlapping: Promise<SwarmSnapshot | null> | undefined
          const { engine, snapshots, reads } = engineWith(() => {
            overlapping = engine.refresh(coordId)
            engine[end](coordId)
          })
          try {
            await engine.refresh(coordId)
            expect(await overlapping).toBeNull()
            expect(reads()).toBe(1)
            expect(snapshots).toEqual([])
          } finally {
            engine.stop()
          }
        },
      )

      it.each(['stop', 'forget'] as const)(
        'emits nothing when %s() comes while the watcher is being set up',
        async (end) => {
          const dir = await setupSwarmDir(coordId)
          await writeFile(path.join(dir, 'members.json'), membersJson('WAITING'))
          let lookups = 0
          const { engine, snapshots, reads } = engineWith(
            () => {},
            () => {
              // The first lookup is for the read, the second for the watcher.
              if (++lookups === 2) engine[end](coordId)
              return 'antigravity-cli'
            },
          )
          try {
            await engine.refresh(coordId)
            expect(lookups).toBe(2)
            expect(reads()).toBe(1)
            expect(snapshots).toEqual([])
          } finally {
            engine.stop()
          }
        },
      )
    })

    it('keeps the members and their wake when members.json is read half written', async () => {
      const coordId = 'coord-torn-members'
      const workerConv = 'worker-torn-members'
      const dir = await setupSwarmDir(coordId)
      const membersFile = path.join(dir, 'members.json')
      const members = (wakeMode: string) =>
        JSON.stringify({
          title: 'Torn',
          members: {
            coordinator: { conversation_id: coordId, role: 'coordinator', phase: 'RUNNING' },
            builder: {
              conversation_id: workerConv,
              role: 'worker',
              phase: 'RUNNING',
              wake_mode: wakeMode,
              wait_since: 10,
              killed: false,
            },
          },
        })
      await writeFile(
        path.join(dir, 'board.jsonl'),
        JSON.stringify({ seq: 10, agent: 'coordinator', text: 'go', time: '2026-12-17T04:10:01Z' }),
      )
      await writeFile(membersFile, members('mentions'))

      const woken: string[][] = []
      const memberCounts: number[] = []
      const engine = new AgySwarm({
        home: tempHome,
        debounceMs: 200,
        pollMs: 5_000,
        memberRuntimeState: () => ({ running: false }),
        onSnapshot: (_coord, snapshot) => memberCounts.push(snapshot.members.length),
        onMemberDiskWake: (_coord, ids) => woken.push([...ids]),
      })
      try {
        await engine.refresh(coordId)
        await writeFile(membersFile, members('working').slice(0, 40))
        await engine.refresh(coordId)
        expect(engine.diskMemberStateOf(coordId, workerConv, 'builder')).toBe('waiting')

        await writeFile(membersFile, members('working'))
        await vi.waitFor(() => expect(woken).toEqual([[workerConv]]), { timeout: 10_000 })
        expect(engine.diskMemberStateOf(coordId, workerConv, 'builder')).toBe('working')
        expect(memberCounts.every((count) => count === 2)).toBe(true)
      } finally {
        engine.stop()
      }
    })

    it('wakes channel subscribers on disk and derives matching channel board target, filter, and lane handoff (#7177)', async () => {
      const coordId = 'coord-channel-wake-7177'
      const dir = await setupSwarmDir(coordId)

      await writeFile(
        path.join(dir, 'swarm.json'),
        JSON.stringify({ version: 1, swarm_id: coordId, created_at: '2026-12-14T10:00:00Z' }),
      )
      await writeFile(
        path.join(dir, 'members.json'),
        JSON.stringify({
          title: 'Channel Wake',
          members: {
            coordinator: {
              conversation_id: coordId,
              role: 'coordinator',
              phase: 'WAITING',
              channels: ['general'],
            },
            api: {
              conversation_id: 'conv-api',
              role: 'worker',
              phase: 'WAITING',
              channels: ['general'],
            },
            web: {
              conversation_id: 'conv-web',
              role: 'worker',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              wait_since: 1,
              channels: ['general', 'ui'],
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
            text: 'Stand by for layout check.',
            time: '2026-12-14T10:01:00Z',
            kind: 'brief',
          }),
          JSON.stringify({
            seq: 2,
            agent: 'api',
            text: '@#ui Please review layout.',
            time: '2026-12-14T10:06:00Z',
          }),
        ].join('\n'),
      )

      const snapshot = await readAgySwarmFromDisk(coordId, { home: tempHome })
      expect(snapshot).not.toBeNull()
      expect(snapshot!.members.find((m) => m.name === 'web')?.state).toBe('working')

      const board = deriveSwarmBoardMessages(snapshot!, [])
      expect(board[1]).toMatchObject({
        from: 'api',
        to: '#ui',
        audience: ['web'],
      })
      expect(swarmBoardMessageInvolvesMember(board[1]!, 'web')).toBe(true)
      expect(swarmBoardMessageInvolvesMember(board[1]!, 'coordinator')).toBe(false)

      const lanes = deriveSwarmLanes(snapshot!, [], Date.parse('2026-12-14T10:08:00Z'))
      expect(lanes.tasks.find((t) => t.id === 'run-web')).toMatchObject({
        agentId: 'web',
        status: 'running',
        start: Date.parse('2026-12-14T10:06:00Z'),
      })
      expect(lanes.tasks.find((t) => t.id === 'p-2')?.handoffTo).toBe('run-web')
    })
  })

  describe('board.jsonl naive timestamp UTC normalization', () => {
    it('normalizes UTC+8 naive board timestamps against UTC created_at and produces exact lane epochs', async () => {
      const coordId = 'coord-tz-utc8'
      const dir = await setupSwarmDir(coordId)

      await writeFile(
        path.join(dir, 'swarm.json'),
        JSON.stringify({
          version: 1,
          swarm_id: coordId,
          created_at: '2026-12-13T18:49:52Z',
        }),
      )
      await writeFile(
        path.join(dir, 'members.json'),
        JSON.stringify({
          title: 'Timezone Repro',
          members: {
            coordinator: { conversation_id: coordId, role: 'coordinator', phase: 'WAITING' },
            worker: { conversation_id: 'w-tz-1', role: 'worker', phase: 'WAITING' },
          },
        }),
      )
      await writeFile(
        path.join(dir, 'board.jsonl'),
        [
          JSON.stringify({
            seq: 1,
            agent: 'coordinator',
            text: '@worker Start calibration task',
            time: '2026-12-14 02:49:52',
            kind: 'brief',
          }),
          JSON.stringify({
            seq: 2,
            agent: 'worker',
            text: '@coordinator [done] Finished calibration',
            time: '2026-12-14 02:57:50',
          }),
        ].join('\n'),
      )

      const snapshot = await readAgySwarmFromDisk(coordId, { home: tempHome })
      expect(snapshot).not.toBeNull()
      expect(snapshot!.posts.map((p) => p.time)).toEqual([
        '2026-12-13T18:49:52.000Z',
        '2026-12-13T18:57:50.000Z',
      ])

      const now = Date.parse('2026-12-13T18:59:49Z')
      const lanes = deriveSwarmLanes(snapshot!, [], now)
      expect(lanes.tasks.find((t) => t.id === 'p-2')).toMatchObject({
        start: Date.UTC(2026, 11, 13, 18, 49, 52),
        end: Date.UTC(2026, 11, 13, 18, 57, 50),
      })
      expect(lanes.latestActivityAt).toBe(Date.UTC(2026, 11, 13, 18, 57, 50))
    })

    it('normalizes naive timestamps across UTC-8, UTC+5:30, and UTC+0 writers', async () => {
      const cases = [
        {
          id: 'coord-tz-minus8',
          createdAt: '2026-12-13T18:49:52Z',
          post1: '2026-12-13 10:49:54',
          post2: '2026-12-13 10:57:50',
          expected1: '2026-12-13T18:49:54.000Z',
          expected2: '2026-12-13T18:57:50.000Z',
        },
        {
          id: 'coord-tz-plus530',
          createdAt: '2026-12-13T18:49:52Z',
          post1: '2026-12-14 00:19:52',
          post2: '2026-12-14 00:27:50',
          expected1: '2026-12-13T18:49:52.000Z',
          expected2: '2026-12-13T18:57:50.000Z',
        },
        {
          id: 'coord-tz-utc0',
          createdAt: '2026-12-13T18:49:52Z',
          post1: '2026-12-13 18:49:52',
          post2: '2026-12-13 18:57:50',
          expected1: '2026-12-13T18:49:52.000Z',
          expected2: '2026-12-13T18:57:50.000Z',
        },
      ]

      for (const tc of cases) {
        const dir = await setupSwarmDir(tc.id)
        await writeFile(
          path.join(dir, 'swarm.json'),
          JSON.stringify({ version: 1, swarm_id: tc.id, created_at: tc.createdAt }),
        )
        await writeFile(
          path.join(dir, 'board.jsonl'),
          [
            JSON.stringify({ seq: 1, agent: 'coordinator', text: '@w go', time: tc.post1 }),
            JSON.stringify({ seq: 2, agent: 'w', text: '[done] ok', time: tc.post2 }),
          ].join('\n'),
        )

        const snapshot = await readAgySwarmFromDisk(tc.id, { home: tempHome })
        expect(snapshot!.posts.map((p) => p.time)).toEqual([tc.expected1, tc.expected2])
      }
    })

    it('falls back to board.jsonl mtime when created_at is missing or out of window', async () => {
      // Missing swarm.json / created_at: infer UTC+8 from board.jsonl mtime.
      const missingId = 'coord-tz-missing-created'
      const missingDir = await setupSwarmDir(missingId)
      const missingBoard = path.join(missingDir, 'board.jsonl')
      await writeFile(
        missingBoard,
        [
          JSON.stringify({
            seq: 1,
            agent: 'coordinator',
            text: '@worker start',
            time: '2026-12-14 02:49:52',
            kind: 'brief',
          }),
          JSON.stringify({
            seq: 2,
            agent: 'worker',
            text: '@coordinator [done] ok',
            time: '2026-12-14 02:57:50',
          }),
        ].join('\n'),
      )
      const mtimeUtc8 = new Date('2026-12-13T18:57:52Z')
      await utimes(missingBoard, mtimeUtc8, mtimeUtc8)

      const missingSnap = await readAgySwarmFromDisk(missingId, { home: tempHome })
      expect(missingSnap!.createdAt).toBeNull()
      expect(missingSnap!.posts.map((p) => p.time)).toEqual([
        '2026-12-13T18:49:52.000Z',
        '2026-12-13T18:57:50.000Z',
      ])

      // Stale created_at outside [-12h, +14h]: fall back to board.jsonl mtime (UTC-8 writer).
      const staleId = 'coord-tz-stale-created'
      const staleDir = await setupSwarmDir(staleId)
      await writeFile(
        path.join(staleDir, 'swarm.json'),
        JSON.stringify({ version: 1, swarm_id: staleId, created_at: '2026-12-10T00:00:00Z' }),
      )
      const staleBoard = path.join(staleDir, 'board.jsonl')
      await writeFile(
        staleBoard,
        [
          JSON.stringify({
            seq: 1,
            agent: 'coordinator',
            text: '@worker start',
            time: '2026-12-13 10:49:52',
          }),
          JSON.stringify({
            seq: 2,
            agent: 'worker',
            text: '[done] ok',
            time: '2026-12-13 10:57:50',
          }),
        ].join('\n'),
      )
      const mtimeMinus8 = new Date('2026-12-13T18:57:55Z')
      await utimes(staleBoard, mtimeMinus8, mtimeMinus8)

      const staleSnap = await readAgySwarmFromDisk(staleId, { home: tempHome })
      expect(staleSnap!.posts.map((p) => p.time)).toEqual([
        '2026-12-13T18:49:52.000Z',
        '2026-12-13T18:57:50.000Z',
      ])
    })

    it('falls back to host local time when both anchors are out of range and leaves explicit/short times untouched', async () => {
      // Both anchors unavailable/out-of-range -> host local time fallback.
      const fallbackId = 'coord-tz-local-fallback'
      const fallbackDir = await setupSwarmDir(fallbackId)
      const fallbackBoard = path.join(fallbackDir, 'board.jsonl')
      const rawNaive = '2026-12-14 02:49:52'
      await writeFile(
        fallbackBoard,
        JSON.stringify({ seq: 1, agent: 'coordinator', text: 'note', time: rawNaive }),
      )
      const farFutureMtime = new Date('2026-12-20T00:00:00Z')
      await utimes(fallbackBoard, farFutureMtime, farFutureMtime)

      const fallbackSnap = await readAgySwarmFromDisk(fallbackId, { home: tempHome })
      expect(fallbackSnap!.posts[0]!.time).toBe(new Date(rawNaive.replace(' ', 'T')).toISOString())

      // Explicit UTC/offset ISO timestamps and short HH:MM clocks stay verbatim.
      const untouchedId = 'coord-tz-untouched'
      const untouchedDir = await setupSwarmDir(untouchedId)
      await writeFile(
        path.join(untouchedDir, 'swarm.json'),
        JSON.stringify({ version: 1, swarm_id: untouchedId, created_at: '2026-12-13T18:49:52Z' }),
      )
      await writeFile(
        path.join(untouchedDir, 'board.jsonl'),
        [
          JSON.stringify({
            seq: 1,
            agent: 'coordinator',
            text: 'utc post',
            time: '2026-12-13T18:49:52Z',
          }),
          JSON.stringify({
            seq: 2,
            agent: 'worker',
            text: 'offset post',
            time: '2026-12-14T02:51:00+08:00',
          }),
          JSON.stringify({
            seq: 3,
            agent: 'worker',
            text: 'short clock',
            time: '12:34',
          }),
        ].join('\n'),
      )

      const untouchedSnap = await readAgySwarmFromDisk(untouchedId, { home: tempHome })
      expect(untouchedSnap!.posts.map((p) => p.time)).toEqual([
        '2026-12-13T18:49:52Z',
        '2026-12-14T02:51:00+08:00',
        '12:34',
      ])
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
          { timeout: 10_000 },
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

        // A read can start between the two writes, so wait for the content, not the first disk read.
        await vi.waitFor(
          () =>
            expect(received.at(-1)).toMatchObject({
              source: 'disk',
              title: 'Refactor Auth (Disk)',
            }),
          { timeout: 10_000 },
        )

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
        await vi.waitFor(() => expect(received.at(-1)?.posts.length).toBe(2), { timeout: 10_000 })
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
