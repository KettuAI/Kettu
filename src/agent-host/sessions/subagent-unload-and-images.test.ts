// 验证 1.3 内存优化与 sessions.json 少写：
// 1. 非 Antigravity harness 已结束子 Agent 自动落盘并从活跃内存卸载，唤醒按需从 SQLite 恢复不覆盖旧历史且保留 subagent 元数据；
// 2. 会话 revive 时不再一次性加载全部历史子 Agent；
// 3. 内存条目中的大图片 base64 写盘成功后降级为 blob 引用，原始字节完整保留在 SQLite；
// 4. 切换已读会话（setShown）不触发 sessions.json 写盘。

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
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
import { AcpConnection, inProcessTransport } from '../acp/connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'
import { inThreadWorker } from '../testing/thread-worker'
import { EMPTY_SESSION, INLINE_MEDIA_LIMIT } from '../threads/model'
import { ThreadStore } from '../threads/store'

const log = () => {}

let dir: string
let repo: string
const cleanups: (() => Promise<void> | void)[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-mem-opt-'))
  repo = path.join(dir, 'repo')
  await mkdir(repo, { recursive: true })
})

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
  await rm(dir, { recursive: true, force: true })
})

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('Timed out waiting for condition')
}

function makeDeps(options: {
  init: Awaited<ReturnType<AcpConnection['initialize']>>
  connection: AcpConnection
  threads: ThreadStore
  file: ReturnType<typeof sessionsFile>
}) {
  const runtime = { init: options.init, connection: options.connection }
  const agents = {
    has: () => true,
    hasContext: () => false,
    name: () => 'OpenCode',
    assertEnabled: () => {},
    runningConfig: () => null,
    sessionsChanged: () => {},
    signedIn: () => {},
    restoreConfig: (_agentId: string, config: unknown[]) => config,
    status: () => ({ state: 'ready', capabilities: options.init.capabilities }),
    whileOpening: (_agentId: string, start: Promise<unknown>) => start,
    runtime: () => runtime,
    ensureReady: async () => runtime,
  } as unknown as AgentManager

  return new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [{ path: repo, name: 'repo' }],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: options.file,
    returned: returnedFile(dir, log),
    portOpen: () => false,
    threads: options.threads,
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
    timings: {
      flushMs: 5,
      checkpointMs: 15,
      unloadSubagentMs: 30,
      releaseHiddenMs: 60_000,
      releaseShownMs: 60_000,
    },
  })
}

describe('phase1 memory & sessions.json optimizations', () => {
  it('unloads finished non-antigravity subagents, skips loading them on revive, and hydrates safely on wake', async () => {
    const parentAcp = 'acp-parent-1'
    const childAcp = 'acp-child-1'
    let clientCtx: AgentContext | null = null

    const app = agent({ name: 'generic-acp-test' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: {}, load: {}, resume: {} },
        },
        agentInfo: { name: 'Generic ACP Agent', version: '1.0.0' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: parentAcp }))
      .onRequest(methods.agent.session.resume, () => ({}))
      .onRequest(methods.agent.session.close, () => ({}))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        clientCtx = ctx.client
        return { stopReason: 'end_turn' }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'opencode',
      name: 'OpenCode',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log,
    })
    cleanups.push(() => connection.close())
    const init = await connection.initialize('1.0.0')

    const threads = new ThreadStore({
      file: path.join(dir, 'threads.db'),
      createWorker: inThreadWorker,
      log,
    })
    cleanups.push(() => threads.close())

    const parentId = 'parent-sess-1'
    const histChildId = 'hist-child-1'
    const file = sessionsFile(dir, log)
    const now = 10_000
    const seedRecords: SessionRecord[] = [
      {
        id: parentId,
        agentId: 'opencode',
        acpSessionId: parentAcp,
        projectPath: repo,
        title: 'Parent session',
        createdAt: now,
        updatedAt: now,
        lastViewedAt: now,
        parentId: null,
        origin: 'user',
        description: null,
        branch: null,
      },
      {
        id: histChildId,
        agentId: 'opencode',
        acpSessionId: childAcp,
        projectPath: repo,
        title: 'Historical subagent',
        createdAt: now,
        updatedAt: now,
        lastViewedAt: null,
        parentId,
        origin: 'subagent',
        description: 'old task',
        branch: null,
      },
    ]
    file.save({ version: 1, sessions: seedRecords })
    await file.flush()

    await threads.write(parentId, {
      head: { agentId: 'opencode', acpSessionId: parentAcp },
      session: { ...EMPTY_SESSION, title: 'Parent session' },
      entries: [
        { pos: 0, entry: { kind: 'user', id: 'e:1', content: [{ type: 'text', text: 'hi' }] } },
      ],
      replace: true,
    })
    await threads.write(histChildId, {
      head: { agentId: 'opencode', acpSessionId: childAcp },
      session: {
        ...EMPTY_SESSION,
        title: 'Historical subagent',
        subagent: {
          description: 'old task',
          canCancel: false,
          stateKnown: true,
          stopReason: 'end_turn',
          model: 'test-model',
        },
      },
      entries: [
        {
          pos: 0,
          entry: {
            kind: 'agent',
            id: 'e:1',
            markdown: 'Earlier subagent answer',
            attachments: [],
            streaming: false,
          },
        },
      ],
      replace: true,
    })

    const sessions = makeDeps({ init, connection, threads, file })
    cleanups.push(() => sessions.flush())
    await sessions.load()

    const liveMap = (
      sessions as unknown as {
        live: Map<
          string,
          {
            thread: {
              order: string[]
              byId: Record<string, { kind: string; markdown?: string }>
              session: { subagent?: { model?: string } }
            }
          }
        >
      }
    ).live

    // 1. 打开并发送消息触发 revive：父会话进入内存，历史子 Agent 不再被一次性读入 live 内存。
    await sessions.open(parentId)
    await sessions.prompt(parentId, [{ type: 'text', text: 'continue' }])
    expect(liveMap.has(parentId)).toBe(true)
    expect(liveMap.has(histChildId)).toBe(false)

    // 2. 唤醒已卸载的历史子 Agent：发 subagent running + 新消息，不覆盖旧历史且保留 subagent.model。
    const parentLive = liveMap.get(parentId)
    ;(sessions as unknown as { applySubagent: (p: unknown, e: unknown) => void }).applySubagent(
      parentLive,
      {
        kind: 'subagent',
        sessionId: childAcp,
        state: { kind: 'running' },
      },
    )

    await waitFor(() => liveMap.has(histChildId))
    const revivedChild = liveMap.get(histChildId)!
    expect(revivedChild.thread.order.length).toBeGreaterThanOrEqual(1)
    expect(revivedChild.thread.session.subagent?.model).toBe('test-model')

    await clientCtx!.notify(methods.client.session.update, {
      sessionId: childAcp,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Follow-up answer' },
      } as SessionUpdate,
    })
    await waitFor(() =>
      Object.values(revivedChild.thread.byId).some((e) => e.markdown?.includes('Follow-up answer')),
    )

    // 3. 子 Agent 回到 idle 后自动落盘并从活跃内存卸载。
    ;(sessions as unknown as { applySubagent: (p: unknown, e: unknown) => void }).applySubagent(
      parentLive,
      {
        kind: 'subagent',
        sessionId: childAcp,
        state: { kind: 'idle', stopReason: 'end_turn', error: null },
      },
    )
    await waitFor(() => !liveMap.has(histChildId))

    // 验证磁盘上同时保留了第一轮历史与第二轮新增内容。
    const persisted = await threads.load(histChildId)
    expect(persisted).not.toBeNull()
    const texts = persisted!.entries
      .map((item) => (item.entry.kind === 'agent' ? item.entry.markdown : ''))
      .filter(Boolean)
    expect(texts.some((t) => t.includes('Earlier subagent answer'))).toBe(true)
    expect(texts.some((t) => t.includes('Follow-up answer'))).toBe(true)
  })

  it('downgrades large in-memory base64 images to blob refs after checkpoint write and skips sessions.json rewrite on viewing read sessions', async () => {
    const parentAcp = 'acp-img-1'
    const bigBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 4096, 0x42)
    const bigBase64 = bigBytes.toString('base64')

    const app = agent({ name: 'img-test-agent' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: { name: 'Img Agent', version: '1.0.0' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: parentAcp }))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        await ctx.client.notify(methods.client.session.update, {
          sessionId: parentAcp,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'image',
              mimeType: 'image/png',
              data: bigBase64,
            },
          } as SessionUpdate,
        })
        return { stopReason: 'end_turn' }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'opencode',
      name: 'OpenCode',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log,
    })
    cleanups.push(() => connection.close())
    const init = await connection.initialize('1.0.0')

    const threads = new ThreadStore({
      file: path.join(dir, 'threads-img.db'),
      createWorker: inThreadWorker,
      log,
    })
    cleanups.push(() => threads.close())

    const file = sessionsFile(dir, log)
    const s1 = 'read-sess-1'
    const s2 = 'read-sess-2'
    file.save({
      version: 1,
      sessions: [
        {
          id: s1,
          agentId: 'opencode',
          acpSessionId: 'acp-r1',
          projectPath: repo,
          title: 'Read 1',
          createdAt: 100,
          updatedAt: 100,
          lastViewedAt: 100,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
        {
          id: s2,
          agentId: 'opencode',
          acpSessionId: 'acp-r2',
          projectPath: repo,
          title: 'Read 2',
          createdAt: 100,
          updatedAt: 100,
          lastViewedAt: 100,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
      ],
    })
    await file.flush()

    const sessions = makeDeps({ init, connection, threads, file })
    cleanups.push(() => sessions.flush())
    await sessions.load()

    const saveSpy = vi.spyOn(file, 'save')
    sessions.show([s1], 'port-1')
    sessions.show([s2], 'port-1')
    sessions.show([s1], 'port-1')
    // 切换已读会话绝不应重写 sessions.json。
    expect(saveSpy).not.toHaveBeenCalled()

    // 创建会话并触发包含大图片的回复，验证落盘后内存中 base64 降级为 blob 引用。
    const created = await sessions.create(
      { agentId: 'opencode', projectPath: repo, prompt: [{ type: 'text', text: 'show image' }] },
      'port-1',
    )
    const liveMap = (
      sessions as unknown as {
        live: Map<
          string,
          {
            thread: {
              byId: Record<string, { kind: string; attachments?: Array<Record<string, unknown>> }>
            }
          }
        >
      }
    ).live

    await waitFor(() => {
      const live = liveMap.get(created.id)
      if (!live) return false
      return Object.values(live.thread.byId).some(
        (entry) =>
          entry.kind === 'agent' &&
          entry.attachments?.some((att) => att.kind === 'image' && typeof att.blob === 'string'),
      )
    })

    const live = liveMap.get(created.id)!
    const agentEntry = Object.values(live.thread.byId).find((e) => e.kind === 'agent')!
    const imageAtt = agentEntry.attachments!.find((att) => att.kind === 'image')!
    expect(typeof imageAtt.blob).toBe('string')
    expect('data' in imageAtt).toBe(false)

    // 确认 SQLite blobs 表中保存着完全一致的原始图片字节。
    const storedBlob = await threads.blob(created.id, imageAtt.blob as string)
    expect(storedBlob).not.toBeNull()
    expect(Buffer.from(storedBlob!.data).equals(bigBytes)).toBe(true)

    // 验证 sessions.json 局部增量序列化输出与全量 JSON.stringify 逐字节等价，且重命名单条记录能正确刷新缓存。
    sessions.rename(s1, 'Renamed Read 1')
    await file.flush()
    const rawOnDisk = await readFile(file.file, 'utf8')
    const parsed = JSON.parse(rawOnDisk) as {
      version: number
      sessions: Array<{ id: string; customTitle?: string }>
    }
    expect(rawOnDisk).toBe(`${JSON.stringify(parsed)}\n`)
    expect(parsed.sessions.find((item) => item.id === s1)?.customTitle).toBe('Renamed Read 1')
    expect(parsed.sessions.find((item) => item.id === s2)).toBeDefined()
  })
})
