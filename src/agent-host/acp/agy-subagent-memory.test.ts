// 端到端验证 agy 子代理内存治理（P0 + P1 + P2）：
// 1. P0：长会话恢复后再启动新子代理时，不再把早已完成的历史子代理重新 session/load 进父 agy 进程；
// 2. P1-A：子代理结束并写入 threads SQLite 后自动从宿主活跃内存卸载，点开回看走只读分页，被唤醒时按需恢复不覆盖旧历史；
// 3. P1-B：同一 agy 进程累计完成多个子代理后，在完全空闲时自动热回收清堆；系统内存 critical 时立即释放空闲 agy 进程；
// 4. P2：本地尚无内容缓存的历史 agy 子代理，点开时通过一次性独立临时进程单条回放、落盘并立刻关闭临时进程，二次点开直接命中 SQLite。

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  agent,
  methods,
  type AgentContext,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentManager } from '../agents'
import type { AgyChild } from './agy-subagents'
import { AcpConnection, inProcessTransport } from './connection'
import { Diagnostics } from '../diagnostics'
import { IdleRelease } from '../idle-release'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents, type SessionTimings } from '../sessions'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'
import { inThreadWorker } from '../testing/thread-worker'
import { EMPTY_SESSION } from '../threads/model'
import { ThreadStore } from '../threads/store'

const RUNNING = 'CASCADE_RUN_STATUS_RUNNING'
const IDLE = 'CASCADE_RUN_STATUS_IDLE'
const PARENT_ACP = 'agy-parent-1'

const log = () => {}

let dir: string
let repo: string
const cleanups: (() => Promise<void> | void)[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-agy-mem-'))
  repo = path.join(dir, 'repo')
  await mkdir(repo, { recursive: true })
})

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
  await rm(dir, { recursive: true, force: true })
})

interface LoadCall {
  sessionId: string
  meta: Record<string, unknown> | undefined
}

interface Harness {
  sessions: SessionManager
  threads: ThreadStore
  connection: AcpConnection
  rows: AgyChild[]
  loads: LoadCall[]
  resumes: string[]
  closes: string[]
  isLive(sessionId: string): boolean
  finishRunningSubagent(acpId: string, finalText?: string): Promise<void>
  wakeExistingSubagent(acpId: string): void
}

async function setupHarness(
  options: {
    seedRecords?: SessionRecord[]
    seedThreads?: Record<string, string[]>
    seedRows?: AgyChild[]
    timings?: Partial<SessionTimings>
    idleRelease?: IdleRelease
    now?: () => number
    standaloneReplies?: Record<string, string>
  } = {},
): Promise<Harness> {
  const rows: AgyChild[] = [...(options.seedRows ?? [])]
  const loads: LoadCall[] = []
  const resumes: string[] = []
  const closes: string[] = []
  const runningResolvers = new Map<string, () => void>()
  const activeClients = new Map<string, AgentContext>()
  let childSeq = 0
  let nextWakeTarget: string | null = null

  const app = agent({ name: 'agy-memory-test' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { close: {}, load: {}, resume: {} },
      },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, () => ({ sessionId: PARENT_ACP }))
    .onRequest(methods.agent.session.resume, (ctx) => {
      resumes.push(ctx.params.sessionId)
      return {}
    })
    .onRequest(methods.agent.session.close, (ctx) => {
      closes.push(ctx.params.sessionId)
      return {}
    })
    .onRequest(methods.agent.session.load, async (ctx) => {
      const { sessionId } = ctx.params
      loads.push({
        sessionId,
        meta: ctx.params._meta as Record<string, unknown> | undefined,
      })
      const send = (value: object) =>
        ctx.client.notify(methods.client.session.update, {
          sessionId,
          update: value as SessionUpdate,
        })
      const standaloneText = options.standaloneReplies?.[sessionId]
      if (standaloneText) {
        await send({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: `Inspecting issue for ${sessionId}` },
        })
        await send({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: standaloneText },
        })
        return {}
      }
      activeClients.set(sessionId, ctx.client)
      await send({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Initial replay in ${sessionId}` },
      })
      return {}
    })
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      const send = (value: object) =>
        ctx.client.notify(methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: value as SessionUpdate,
        })
      const text = ctx.params.prompt
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map((block) => block.text)
        .join(' ')

      if (text.includes('SPAWN_SUBAGENT')) {
        const subId = `sub-new-${++childSeq}`
        const call = {
          toolCallId: `call_${subId}`,
          name: 'invoke_subagent',
          kind: 'other',
          title: 'Run invoke_subagent',
          rawInput: {
            Prompt: `Fix issue #${childSeq}`,
            Role: `IssueFixer-${childSeq}`,
            TypeName: 'self',
          },
        }
        await send({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' })
        await send({ sessionUpdate: 'tool_call_update', ...call, status: 'completed' })
        rows.push({
          id: subId,
          parentId: ctx.params.sessionId,
          status: RUNNING,
          killed: false,
          agent: 'self',
          title: `IssueFixer-${childSeq}`,
        })
        await new Promise<void>((resolve) => runningResolvers.set(subId, resolve))
        await send({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `Completed ${subId}` },
        })
        return { stopReason: 'end_turn' }
      }

      if (text.includes('WAKE_SUBAGENT') && nextWakeTarget) {
        const targetId = nextWakeTarget
        nextWakeTarget = null
        const call = {
          toolCallId: `call_wake_${targetId}`,
          name: 'send_message',
          kind: 'other',
          title: 'Run send_message',
          rawInput: { Message: 'Follow up on this issue', Recipient: targetId },
        }
        await send({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' })
        await send({ sessionUpdate: 'tool_call_update', ...call, status: 'completed' })
        const existing = rows.find((row) => row.id === targetId)
        if (existing) {
          existing.status = RUNNING
          existing.killed = false
        }
        await new Promise<void>((resolve) => runningResolvers.set(targetId, resolve))
        await send({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `Woken ${targetId} finished` },
        })
        return { stopReason: 'end_turn' }
      }

      await send({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Ack: ${text}` },
      })
      return { stopReason: 'end_turn' }
    })

  const connection = AcpConnection.connect(inProcessTransport(app), {
    agentId: 'antigravity',
    name: 'Google Antigravity',
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
    agyStore: async (parents) =>
      rows.filter((row) => parents.includes(row.parentId)).map((row) => ({ ...row })),
  })
  const init = await connection.initialize('1.0.0')

  const threads = new ThreadStore({
    file: path.join(dir, 'threads.db'),
    createWorker: inThreadWorker,
    log,
  })

  const file = sessionsFile(dir, log)
  if (options.seedRecords?.length) {
    file.save({ version: 1, sessions: options.seedRecords })
    await file.flush()
  }
  for (const [sessionId, messages] of Object.entries(options.seedThreads ?? {})) {
    const rec = options.seedRecords?.find((item) => item.id === sessionId)
    if (!rec) continue
    await threads.write(sessionId, {
      head: { agentId: rec.agentId, acpSessionId: rec.acpSessionId },
      replace: true,
      session: {
        ...EMPTY_SESSION,
        title: rec.title,
        subagent:
          rec.origin === 'subagent'
            ? {
                description: rec.description,
                canCancel: false,
                stateKnown: true,
                stopReason: 'end_turn',
              }
            : null,
      },
      entries: messages.map((markdown, pos) => ({
        pos,
        entry: {
          kind: 'agent',
          id: `e:${pos + 1}`,
          markdown,
          attachments: [],
          streaming: false,
        },
      })),
    })
  }

  const runtime = { init, connection }
  const agents = {
    has: () => true,
    hasContext: () => false,
    name: () => 'Google Antigravity',
    assertEnabled: () => {},
    runningConfig: () => null,
    sessionsChanged: () => {},
    signedIn: () => {},
    restoreConfig: (_agentId: string, config: unknown[]) => config,
    status: () => ({ state: 'ready', capabilities: init.capabilities }),
    whileOpening: (_agentId: string, start: Promise<unknown>) => start,
    runtime: () => runtime,
    ensureReady: async () => runtime,
  } as unknown as AgentManager

  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [{ path: repo, name: 'repo' }],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file,
    returned: returnedFile(dir, log),
    portOpen: () => false,
    threads,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy(
      {},
      {
        get: () => () => {},
      },
    ) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
    ...(options.idleRelease ? { idleRelease: options.idleRelease } : {}),
    ...(options.now ? { now: options.now } : {}),
    timings: {
      flushMs: 5,
      checkpointMs: 20,
      unloadSubagentMs: 40,
      releaseHiddenMs: 60_000,
      releaseShownMs: 60_000,
      releaseUnusedMs: 60_000,
      ...options.timings,
    },
  })
  await sessions.load()

  cleanups.push(async () => {
    sessions.shutdown()
    await sessions.flush()
    await threads.close()
    connection.close()
  })

  const liveMap = (sessions as unknown as { live: Map<string, unknown> }).live

  return {
    sessions,
    threads,
    connection,
    rows,
    loads,
    resumes,
    closes,
    isLive: (sessionId) => liveMap.has(sessionId),
    finishRunningSubagent: async (acpId, finalText) => {
      const client = activeClients.get(acpId)
      if (client && finalText) {
        await client.notify(methods.client.session.update, {
          sessionId: acpId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: finalText },
          } as SessionUpdate,
        })
      }
      const row = rows.find((item) => item.id === acpId)
      if (row) {
        row.status = IDLE
        row.killed = false
      }
      runningResolvers.get(acpId)?.()
      runningResolvers.delete(acpId)
    },
    wakeExistingSubagent: (acpId) => {
      nextWakeTarget = acpId
    },
  }
}

function record(
  overrides: Partial<SessionRecord> & { id: string; acpSessionId: string },
): SessionRecord {
  return {
    agentId: 'antigravity',
    projectPath: repo,
    title: null,
    createdAt: 1,
    updatedAt: 1,
    lastViewedAt: 1,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
    ...overrides,
  }
}

describe('agy subagent memory management (P0 + P1 + P2)', () => {
  it('P0 + P1-A: skips historical finished subagents on resume, unloads finished subagents to SQLite, and reads them offline', async () => {
    const parentId = 'k-parent'
    const oldSubRecords = Array.from({ length: 12 }, (_, i) =>
      record({
        id: `k-old-${i + 1}`,
        acpSessionId: `old-sub-${i + 1}`,
        parentId,
        origin: 'subagent',
        title: `Old Issue #${i + 1}`,
        description: `Fixed old issue #${i + 1}`,
      }),
    )
    const harness = await setupHarness({
      seedRecords: [
        record({ id: parentId, acpSessionId: PARENT_ACP, title: 'Long-lived main' }),
        ...oldSubRecords,
      ],
      seedThreads: {
        [parentId]: ['Main session earlier context.'],
        ...Object.fromEntries(
          oldSubRecords.map((item, i) => [item.id, [`Summary of old issue #${i + 1}`]]),
        ),
      },
      seedRows: oldSubRecords.map((item) => ({
        id: item.acpSessionId,
        parentId: PARENT_ACP,
        status: IDLE,
        killed: true,
        agent: 'self',
        title: item.title ?? '',
      })),
    })

    // 1. 恢复父会话并发送需要启动 1 个新子代理的提示词：
    //    runRevive 不会把 12 个历史子代理读入宿主活跃内存，AgySubagents 也不会把它们 session/load 进父 agy 进程。
    await harness.sessions.prompt(parentId, [{ type: 'text', text: 'SPAWN_SUBAGENT' }])
    await vi.waitFor(
      () => expect(harness.loads.map((call) => call.sessionId)).toEqual(['sub-new-1']),
      { timeout: 3_000 },
    )
    expect(harness.resumes).toEqual([PARENT_ACP])
    for (const oldSub of oldSubRecords) {
      expect(harness.isLive(oldSub.id)).toBe(false)
    }

    const newSubSummary = harness.sessions
      .list()
      .find((item) => item.origin === 'subagent' && item.acpSessionId === 'sub-new-1')!
    expect(newSubSummary).toBeDefined()
    expect(harness.isLive(newSubSummary.id)).toBe(true)

    // 2. 让新子代理完成，并验证它在前台观看期间不会被卸载，切走后自动落盘并从宿主活跃内存卸载。
    harness.sessions.show([newSubSummary.id], 'port-1')
    await harness.finishRunningSubagent('sub-new-1', 'Issue #1 fixed and verified.')
    await vi.waitFor(() => expect(harness.sessions.summary(parentId).status).toBe('ready'), {
      timeout: 3_000,
    })
    await vi.waitFor(
      () => expect(harness.sessions.summary(newSubSummary.id).status).toBe('ready'),
      {
        timeout: 3_000,
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(harness.isLive(newSubSummary.id)).toBe(true)

    // 切离前台后自动落盘并从 this.live 卸载。
    harness.sessions.show([parentId], 'port-1')
    await vi.waitFor(() => expect(harness.isLive(newSubSummary.id)).toBe(false), {
      timeout: 3_000,
    })

    // 3. 再次点开刚卸载的新子代理与任一历史老子代理：均直接走 threads SQLite 只读返回，0 次新 session/load。
    const loadsBeforeOpen = harness.loads.length
    const newSnap = await harness.sessions.open(newSubSummary.id)
    expect(harness.loads.length).toBe(loadsBeforeOpen)
    expect(harness.isLive(newSubSummary.id)).toBe(false)
    expect(newSnap.session.subagent?.stopReason).toBe('end_turn')
    expect(
      newSnap.entries.some(
        (entry) =>
          entry.kind === 'agent' && entry.markdown.includes('Issue #1 fixed and verified.'),
      ),
    ).toBe(true)

    const oldSnap = await harness.sessions.open(oldSubRecords[0]!.id)
    expect(harness.loads.length).toBe(loadsBeforeOpen)
    expect(
      oldSnap.entries.some((e) => e.kind === 'agent' && e.markdown.includes('old issue #1')),
    ).toBe(true)
  })

  it('P1-A: restores an unloaded historical subagent from SQLite before appending new updates when woken up', async () => {
    const parentId = 'k-parent'
    const childId = 'k-old-wake'
    const childAcp = 'old-wake-1'
    const harness = await setupHarness({
      seedRecords: [
        record({ id: parentId, acpSessionId: PARENT_ACP, title: 'Main' }),
        record({
          id: childId,
          acpSessionId: childAcp,
          parentId,
          origin: 'subagent',
          title: 'IssueFixer',
          description: 'Fix issue #42',
        }),
      ],
      seedThreads: {
        [parentId]: ['Main turn 1.'],
        [childId]: ['Earlier archived result for issue #42.'],
      },
      seedRows: [
        {
          id: childAcp,
          parentId: PARENT_ACP,
          status: IDLE,
          killed: true,
          agent: 'self',
          title: 'IssueFixer',
        },
      ],
    })

    expect(harness.isLive(childId)).toBe(false)
    harness.wakeExistingSubagent(childAcp)
    await harness.sessions.prompt(parentId, [{ type: 'text', text: 'WAKE_SUBAGENT' }])

    await vi.waitFor(
      () => expect(harness.loads.map((call) => call.sessionId)).toEqual([childAcp]),
      { timeout: 3_000 },
    )
    expect(harness.isLive(childId)).toBe(true)

    await harness.finishRunningSubagent(childAcp, 'Follow-up fix for issue #42.')
    await vi.waitFor(() => expect(harness.sessions.summary(parentId).status).toBe('ready'), {
      timeout: 3_000,
    })

    // 结束后再次自动落盘并卸载；重新点开验证旧历史与新追加内容都完整保留且无重复回放。
    await vi.waitFor(() => expect(harness.isLive(childId)).toBe(false), { timeout: 3_000 })
    const snap = await harness.sessions.open(childId)
    const texts = snap.entries
      .filter((entry) => entry.kind === 'agent')
      .map((entry) => entry.markdown)
    expect(texts).toContain('Earlier archived result for issue #42.')
    expect(texts).toContain('Follow-up fix for issue #42.')
    expect(texts.join('\n')).not.toContain('Initial replay')
  })

  it('P1-B: recycles an idle agy process after completing enough subagents and immediately on critical memory', async () => {
    let memState: 'plenty' | 'critical' = 'plenty'
    let onChanged: () => void = () => {}
    const idleRelease = new IdleRelease({
      platform: 'darwin',
      settings: () => ({ release: 'auto', outOfView: 15, inView: 30, limit: 5 }),
      log: () => {},
      changed: () => onChanged(),
      read: async () => ({ state: memState, available: memState === 'critical' ? 5 : 40 }),
    })
    idleRelease.start()
    cleanups.push(() => idleRelease.stop())

    const parentId = 'k-parent'
    const harness = await setupHarness({
      seedRecords: [record({ id: parentId, acpSessionId: PARENT_ACP, title: 'Long main' })],
      seedThreads: { [parentId]: ['Initial prompt.'] },
      idleRelease,
      timings: {
        agyRecycleSubagents: 2,
        releaseAgySubagentMs: 80,
        releaseShownMs: 60_000,
        releaseHiddenMs: 60_000,
      },
    })
    onChanged = () => harness.sessions.idleRulesChanged()

    // 主会话一直在前台显示。
    harness.sessions.show([parentId], 'port-1')

    // 连续跑完 2 个子代理达到 agyRecycleSubagents 阈值。
    for (let i = 1; i <= 2; i++) {
      const subId = `sub-new-${i}`
      await harness.sessions.prompt(parentId, [{ type: 'text', text: 'SPAWN_SUBAGENT' }])
      await vi.waitFor(
        () => expect(harness.loads.some((call) => call.sessionId === subId)).toBe(true),
        { timeout: 3_000 },
      )
      await harness.finishRunningSubagent(subId, `Finished sub ${i}`)
      await vi.waitFor(() => expect(harness.sessions.summary(parentId).status).toBe('ready'), {
        timeout: 3_000,
      })
    }

    // 主会话完全空闲达到 releaseAgySubagentMs 后，自动关闭旧 agy 进程清堆，但主会话记录保留。
    await vi.waitFor(() => expect(harness.closes).toContain(PARENT_ACP), { timeout: 3_000 })
    expect(harness.isLive(parentId)).toBe(false)
    expect(harness.sessions.summary(parentId).id).toBe(parentId)

    // 下次继续发消息时以 session/resume 拉起干净新进程，且不再把前面 2 个已完成的旧子代理重新 load 进新进程。
    const loadsBeforeResume = harness.loads.length
    await harness.sessions.prompt(parentId, [{ type: 'text', text: 'Continue after recycle' }])
    await vi.waitFor(() => expect(harness.sessions.summary(parentId).status).toBe('ready'), {
      timeout: 3_000,
    })
    expect(harness.resumes).toEqual([PARENT_ACP, PARENT_ACP])
    expect(harness.loads.length).toBe(loadsBeforeResume)
    expect(harness.isLive(parentId)).toBe(true)

    // 系统内存进入 critical 时，空闲 agy 进程立即触发释放。
    const closesBeforeCritical = harness.closes.length
    memState = 'critical'
    // 模拟内存轮询读到 critical 并通知宿主刷新释放计划。
    await (idleRelease as unknown as { readNow(): Promise<void> }).readNow()
    await vi.waitFor(() => expect(harness.closes.length).toBeGreaterThan(closesBeforeCritical), {
      timeout: 3_000,
    })
  }, 15_000)

  it('P2: lazy-loads an uncached historical agy subagent in an isolated temporary process and caches it to SQLite', async () => {
    const parentId = 'k-parent'
    const childId = 'k-uncached-sub'
    const childAcp = 'uncached-sub-1'
    const harness = await setupHarness({
      seedRecords: [
        record({ id: parentId, acpSessionId: PARENT_ACP, title: 'Main' }),
        record({
          id: childId,
          acpSessionId: childAcp,
          parentId,
          origin: 'subagent',
          title: 'Legacy Issue #99',
          description: 'Investigated legacy issue #99',
        }),
      ],
      // 仅父会话有存储线程，历史子代理本地 SQLite 尚无内容缓存。
      seedThreads: {
        [parentId]: ['Main turn.'],
      },
      standaloneReplies: {
        [childAcp]: 'Root cause of issue #99 found and patched.',
      },
    })

    // 首次点开未缓存的历史子代理：
    // 1. 发出不带 sh.kettu/parent-session 的独立 session/load（绝不灌入父 agy 进程）；
    // 2. 回放完整内容并永久落盘进 SQLite；
    // 3. 紧接着立刻 session/close 关闭一次性临时 agy 进程，并清理宿主临时 Live 对象。
    const first = await harness.sessions.open(childId)
    expect(harness.loads).toEqual([{ sessionId: childAcp, meta: undefined }])
    expect(harness.closes).toContain(childAcp)
    expect(harness.isLive(childId)).toBe(false)
    expect(
      first.entries.some(
        (entry) =>
          entry.kind === 'agent' &&
          entry.markdown.includes('Root cause of issue #99 found and patched.'),
      ),
    ).toBe(true)

    // 二次点开同一历史子代理：直接命中 SQLite 缓存，不再启动临时进程，0 次新增 load/close。
    const loadCount = harness.loads.length
    const closeCount = harness.closes.length
    const second = await harness.sessions.open(childId)
    expect(harness.loads.length).toBe(loadCount)
    expect(harness.closes.length).toBe(closeCount)
    expect(
      second.entries.some(
        (entry) =>
          entry.kind === 'agent' &&
          entry.markdown.includes('Root cause of issue #99 found and patched.'),
      ),
    ).toBe(true)
  })

  it('tightens in-view agy release under tight memory pressure and enforces idle process limits', async () => {
    let memState: 'plenty' | 'tight' = 'plenty'
    let onChanged: () => void = () => {}
    let now = 1_000_000
    const idleRelease = new IdleRelease({
      platform: 'darwin',
      // Use a small total RAM budget so limit = floor(700 MB * 0.1 / 300 MB) is tested via custom mode
      // and auto tight mode (inView = 5 min < releaseShownMs = 30 min).
      settings: () => ({ release: 'auto', outOfView: 15, inView: 30, limit: 5 }),
      log: () => {},
      changed: () => onChanged(),
      read: async () => ({
        state: memState,
        available: memState === 'tight' ? 15 : 50,
        pressure: memState === 'tight' ? 2 : 1,
      }),
      // 3.5 GB total => limit = floor(3.5 GiB * 0.1 / 300 MiB) = 1 idle process.
      totalBytes: () => Math.floor(3.5 * 1024 * 1024 * 1024),
    })
    idleRelease.start()
    cleanups.push(() => idleRelease.stop())

    const firstId = 'k-agy-first'
    const secondId = 'k-agy-second'
    const harness = await setupHarness({
      seedRecords: [
        record({ id: firstId, acpSessionId: PARENT_ACP, title: 'First agy' }),
        record({ id: secondId, acpSessionId: 'acp-second-1', title: 'Second agy' }),
      ],
      seedThreads: {
        [firstId]: ['First prompt.'],
        [secondId]: ['Second prompt.'],
      },
      idleRelease,
      now: () => now,
      timings: {
        releaseShownMs: 30 * 60_000,
        releaseHiddenMs: 60_000,
      },
    })
    onChanged = () => harness.sessions.idleRulesChanged()

    // Keep both sessions in view (e.g. split panes) and run one turn on each so both are live and used.
    harness.sessions.show([firstId, secondId], 'port-1')
    await harness.sessions.prompt(firstId, [{ type: 'text', text: 'First turn' }])
    await vi.waitFor(() => expect(harness.sessions.summary(firstId).status).toBe('ready'), {
      timeout: 3_000,
    })

    // Under plenty memory, a single live idle agy session is within the limit (1) and stays alive.
    expect(harness.isLive(firstId)).toBe(true)

    // Starting and finishing a second idle agy session exceeds limit = 1; the older idle one releases.
    now += 1_000
    await harness.sessions.prompt(secondId, [{ type: 'text', text: 'Second turn' }])
    await vi.waitFor(() => expect(harness.sessions.summary(secondId).status).toBe('ready'), {
      timeout: 3_000,
    })
    await vi.waitFor(() => expect(harness.isLive(firstId)).toBe(false), { timeout: 3_000 })
    expect(harness.isLive(secondId)).toBe(true)

    // Entering tight memory pressure shrinks the in-view wait from 30 min to 5 min (rule.inView).
    memState = 'tight'
    await (idleRelease as unknown as { readNow(): Promise<void> }).readNow()
    // Advance clock past the 5-minute tight in-view threshold (still far below 30-minute plenty timeout).
    now += 5 * 60_000 + 1_000
    harness.sessions.idleRulesChanged()
    await vi.waitFor(() => expect(harness.isLive(secondId)).toBe(false), { timeout: 3_000 })
  }, 15_000)
})
