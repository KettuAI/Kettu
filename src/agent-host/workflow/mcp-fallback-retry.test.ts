// Regression tests for #12883: when a workflow step session completes a turn without ever
// connecting to Kettu MCP (triggering stdio bridge fallback), surface the MCP connection failure
// clearly and make step retry open a fresh session using the fallback stdio bridge instead of
// reusing the disconnected session without `report_step`.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  agent as createAcpAgent,
  methods,
  type McpServer as AcpMcpServer,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { AcpConnection, inProcessTransport } from '../acp/connection'
import type { AgentManager } from '../agents'
import { ArtifactService, type SessionToolStatus } from '../artifacts/service'
import type { ArtifactStore } from '../artifacts/store'
import type { ConnectionHooks } from '../connection'
import { Diagnostics } from '../diagnostics'
import { setLocale } from '../i18n'
import { BRIDGE_ENV } from '../marketplace/servers'
import type { PlanToolsDeps } from '../plan-tool'
import type { Projects } from '../projects'
import type { ReportToolsDeps } from '../report-tool'
import { ScratchFolders } from '../scratch'
import type { SessionToolsDeps } from '../session-tools/types'
import { SessionManager } from '../sessions'
import type { SessionEvents, SessionMcp } from '../sessions/deps'
import { McpBridgeFallback } from '../sessions/mcp-bridge-fallback'
import { buildStepTurnEndedPayload } from '../sessions/step-user-text'
import { returnedFile, sessionsFile } from '../storage'
import {
  TaskEngine,
  type TaskEngineDeps,
  type TaskSessionHooksRef,
  type TaskStepStart,
} from './engine'
import { emptyWorkflowsFile, WorkflowLibrary } from './library'
import type { TaskRecord } from './model'
import type { WorkflowAgent } from './picks'

const dirs: string[] = []
const managers: SessionManager[] = []
const connections: AcpConnection[] = []
const services: ArtifactService[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  for (const conn of connections.splice(0)) conn.close()
  for (const svc of services.splice(0)) await svc.stop()
  setLocale('en')
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const SINGLE_STEP = `format: 1
name: Single Step
steps:
  - id: write
    name: Write
    prompt: Write the spec and report_step.
    outcomes:
      - name: Done
        end: done
`

const INTERACTIVE_STEP = `format: 1
name: Interactive Step
steps:
  - id: design
    name: Design
    interactive: true
    prompt: Discuss and report_step when ready.
    outcomes:
      - name: Done
        end: done
`

const PARALLEL_STEPS = `format: 1
name: Parallel Steps
steps:
  - id: split
    name: Split
    prompt: Split work.
    outcomes:
      - name: Done
        to: [left, right]
  - id: left
    name: Left
    prompt: Do left.
    outcomes:
      - name: Done
        end: done
  - id: right
    name: Right
    prompt: Do right.
    outcomes:
      - name: Done
        end: done
`

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve))
}

function makeWorkflowAgent(id: AgentId, model = 'qwen3-coder'): WorkflowAgent {
  return {
    id,
    name: id,
    harness: 'qwen',
    disabled: false,
    missing: false,
    account: { kind: 'account', label: 'Signed in' },
    apiKey: false,
    kettu: true,
    models: [{ value: model, name: model, note: null, efforts: [] }],
    efforts: null,
    limits: () => [],
    skills: new Set(),
    mcp: new Set(),
  }
}

async function createUnitEngine(yaml: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-wf-mcp-'))
  dirs.push(dir)
  const library = new WorkflowLibrary({
    dir,
    file: { load: async () => emptyWorkflowsFile(), save: () => {}, flush: async () => {} },
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log: () => {},
  })
  await library.load()
  const entry = await library.add({ kind: 'file', name: 'wf.yaml', text: yaml })
  await library.approve(entry.id, entry.hash)

  const store = new Map<string, TaskRecord>()
  const created: TaskStepStart[] = []
  const sent: { sessionId: string; text: string }[] = []
  const withdrawn: string[] = []
  const sessions = new Set<string>()
  let n = 0
  let ids = 0

  const deps: TaskEngineDeps = {
    store: {
      put: async (task) => {
        store.set(task.id, structuredClone(task))
        return null
      },
      all: async () => [...store.values()].map((t) => structuredClone(t)),
      remove: async (taskId) => {
        store.delete(taskId)
        return null
      },
    },
    library,
    sessions: {
      createStep: async (params) => {
        created.push(params)
        const id = `step-s${++n}`
        sessions.add(id)
        engine.sessionCreated(id, params.task)
        return { id } as SessionSummary
      },
      send: async (sessionId, text) => {
        sent.push({ sessionId, text })
      },
      cancel: async () => {},
      withdrawPending: (sessionId) => {
        withdrawn.push(sessionId)
      },
      delete: async (sessionId) => {
        sessions.delete(sessionId)
      },
      has: (sessionId) => sessions.has(sessionId),
    },
    worktrees: null,
    titleTask: async () => null,
    git: {
      isRepo: async () => false,
      head: async () => null,
      uncommitted: async () => [],
      merging: async () => false,
      conflicts: async () => [],
      merge: async () => ({ merged: true, conflicts: [], error: null }),
      abortMerge: async () => {},
      contains: async () => false,
      snapshot: async () => '',
      changedSince: async () => [],
    },
    documents: {
      written: async () => ({ ok: false, why: 'not_written' }),
      openComments: async () => [],
    },
    resolveProject: async (p) => p,
    agents: () => [makeWorkflowAgent('qwen')],
    optionsOf: (pick): Record<string, string | boolean> =>
      pick.model ? { model: pick.model } : {},
    pickOf: (agentId, values) => ({
      agentId,
      model: typeof values?.model === 'string' ? values.model : 'qwen3-coder',
      effort: null,
    }),
    events: {
      changed: () => {},
      removed: () => {},
      attention: () => {},
      ended: () => {},
    },
    defaultStepAgent: () => ({ mode: 'auto' }),
    roleHint: async () => null,
    exists: async () => true,
    log: () => {},
    now: () => 1_000,
    random: () => (++ids).toString(16).padStart(12, '0'),
  }
  const engine = new TaskEngine(deps)
  await engine.load()
  return { engine, workflowId: entry.id, created, sent, withdrawn, dir }
}

function isStdioServer(
  server: AcpMcpServer | undefined,
): server is Extract<AcpMcpServer, { command: string }> {
  return server !== undefined && 'command' in server
}

function isHttpServer(
  server: AcpMcpServer | undefined,
): server is Extract<AcpMcpServer, { type: 'http' }> {
  return server !== undefined && 'type' in server && server.type === 'http'
}

function qwenRawConfig(): SessionConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'default',
      options: [{ value: 'default', name: 'Default' }],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'qwen3-coder',
      options: [{ value: 'qwen3-coder', name: 'Qwen3 Coder' }],
    },
  ]
}

describe('step tool discovery without bridge fallback (#14371)', () => {
  function endTurn(id: string, tools: SessionToolStatus, structured = false) {
    return buildStepTurnEndedPayload(
      { id, userTurn: false, stepStructuredReport: structured, record: { agentId: 'codex' } },
      {},
      false,
      null,
      false,
      {
        didMcpFallback: () => false,
        fallbackDescription: () => 'stdio bridge',
        stepTools: tools,
        limit: null,
        output: null,
      },
    )
  }

  async function start(yaml = SINGLE_STEP) {
    const h = await createUnitEngine(yaml)
    const task = await h.engine.start({
      projectPath: h.dir,
      workflowId: h.workflowId,
      text: 'Draft the spec',
      agentId: 'qwen',
      options: { model: 'qwen3-coder' },
    })
    await settle()
    return { ...h, task }
  }

  const offline = { connected: false, shared: false, listedTools: null, reportViaGateway: false }
  const missing = { ...offline, connected: true, listedTools: ['set_plan'] }
  const ready = { ...missing, listedTools: ['report_step'] }

  it('fails an interactive step without waiting for user input', async () => {
    const h = await start(INTERACTIVE_STEP)
    h.engine.turnEnded('step-s1', endTurn('step-s1', missing))
    await settle()
    const round = h.engine.get(h.task.id).rounds[0]!
    expect(round.stuck?.reason).toBe('start_failed')
    expect(round.awaitingUser).toBeFalsy()
    expect(h.sent).toHaveLength(0)
  })

  it('fails a subsequent interactive user turn when step tools go missing', async () => {
    const h = await start(INTERACTIVE_STEP)
    const title = vi.spyOn(
      h.engine as unknown as { maybeGenerateStepTitle(): void },
      'maybeGenerateStepTitle',
    )
    h.engine.turnEnded('step-s1', endTurn('step-s1', ready))
    await settle()
    expect(h.engine.get(h.task.id).rounds[0]?.awaitingUser).toBe(true)

    h.engine.turnEnded('step-s1', {
      ...endTurn('step-s1', missing),
      byUser: true,
      output: 'I cannot call report_step in this session.',
    })
    await settle()
    const round = h.engine.get(h.task.id).rounds[0]!
    expect(round.stuck).toMatchObject({
      reason: 'start_failed',
      detail: expect.stringContaining('did not list report_step'),
    })
    expect(round.awaitingUser).toBeFalsy()
    expect(title).not.toHaveBeenCalled()
  })

  it('does not use a missing-tool error as the step title source', async () => {
    const h = await start()
    const title = vi.spyOn(
      h.engine as unknown as { maybeGenerateStepTitle(): void },
      'maybeGenerateStepTitle',
    )
    h.engine.turnEnded('step-s1', {
      ...endTurn('step-s1', offline),
      output: 'I cannot call report_step in this session.',
    })
    await settle()
    expect(h.engine.get(h.task.id).rounds[0]?.stuck?.reason).toBe('start_failed')
    expect(title).not.toHaveBeenCalled()
  })

  it.each([
    [offline, 'did not connect to Kettu MCP'],
    [missing, 'did not list report_step'],
  ] as const)(
    'fails immediately for %o and checks the retry independently',
    async (status, detail) => {
      const h = await start()
      h.engine.turnEnded('step-s1', endTurn('step-s1', status))
      await settle()
      expect(h.sent).toHaveLength(0)
      const round = h.engine.get(h.task.id).rounds[0]!
      expect(round.stuck).toMatchObject({
        reason: 'start_failed',
        detail: expect.stringContaining(detail),
      })
      expect(round.stuck?.detail).not.toContain('stdio')

      await h.engine.retry(h.task.id, 'write', null)
      await settle()
      expect(h.engine.get(h.task.id).rounds[1]?.sessionId).toBe('step-s2')
      h.engine.turnEnded('step-s2', endTurn('step-s2', ready))
      await settle()
      expect(h.sent.map((message) => message.sessionId)).toEqual(['step-s2'])
    },
  )

  it.each([
    ready,
    { ...offline, shared: true },
    { ...missing, shared: true },
    { ...missing, listedTools: null },
    { ...missing, listedTools: ['call_kettu_tool'], reportViaGateway: true },
  ])('keeps the normal reminder for %o', async (status) => {
    const h = await start()
    h.engine.turnEnded('step-s1', endTurn('step-s1', status))
    await settle()
    expect(h.sent).toHaveLength(1)
    expect(h.engine.get(h.task.id).rounds[0]?.state).toBe('working')
  })

  it('preserves the pick phase after a successful report', async () => {
    const h = await start(PARALLEL_STEPS)
    const result = await h.engine.report('step-s1', {
      outcome: 'Done',
      note: 'Ready',
      artifactId: null,
    })
    expect(result.next.kind).toBe('pick')
    h.engine.turnEnded('step-s1', endTurn('step-s1', missing))
    await settle()
    expect(h.engine.get(h.task.id).rounds[0]?.state).toBe('picking')
  })

  it('leaves a structured report, a pending question and a completed round alone', async () => {
    const h = await start()
    expect(endTurn('step-s1', offline, true)).toEqual({
      byUser: false,
      limit: null,
      structuredReport: true,
    })
    h.engine.waiting('step-s1', true)
    h.engine.turnEnded('step-s1', endTurn('step-s1', offline))
    await settle()
    expect(h.engine.get(h.task.id).rounds[0]?.state).toBe('working')
    h.engine.waiting('step-s1', false)
    await h.engine.report('step-s1', { outcome: 'Done', note: 'Ready', artifactId: null })
    h.engine.turnEnded('step-s1', endTurn('step-s1', missing))
    await settle()
    expect(h.engine.get(h.task.id).status).toBe('done')
    expect(h.sent).toHaveLength(0)
  })
})

describe('workflow step MCP connection failure and fresh-session stdio retry (#12883)', () => {
  it('sticks immediately with start_failed on mcpDisconnected and opens a fresh session on retry instead of reusing the disconnected session', async () => {
    const h = await createUnitEngine(SINGLE_STEP)
    const task = await h.engine.start({
      projectPath: h.dir,
      workflowId: h.workflowId,
      text: 'Draft the spec',
      agentId: 'qwen',
      options: { model: 'qwen3-coder' },
    })
    await settle()

    expect(h.created).toHaveLength(1)
    const firstRound = h.engine.get(task.id).rounds[0]!
    expect(firstRound.sessionId).toBe('step-s1')

    // Turn finishes without connecting to Kettu MCP -> stuck(start_failed), NO reminder sent.
    h.engine.turnEnded('step-s1', {
      byUser: false,
      mcpDisconnected: true,
      error:
        'Kettu MCP did not connect over HTTP in this session, so report_step was unavailable. Future sessions on qwen will use the stdio bridge; retry this step to open a fresh session.',
    })
    await settle()

    expect(h.sent).toHaveLength(0)
    const stuckView = h.engine.get(task.id)
    expect(stuckView.rounds[0]).toMatchObject({
      state: 'stuck',
      sessionId: 'step-s1',
      stuck: {
        reason: 'start_failed',
        detail: expect.stringContaining('report_step'),
      },
    })

    // Clicking Retry stops the disconnected round and opens a brand-new session instead of reusing step-s1.
    await h.engine.retry(task.id, 'write', 'continue with stdio bridge')
    await settle()

    expect(h.withdrawn).toContain('step-s1')
    expect(h.sent).toHaveLength(0)
    expect(h.created).toHaveLength(2)
    expect(h.created[1]?.prompt).toContain('continue with stdio bridge')

    const retriedView = h.engine.get(task.id)
    expect(retriedView.rounds[0]?.state).toBe('stopped')
    expect(retriedView.rounds[1]).toMatchObject({
      state: 'working',
      sessionId: 'step-s2',
    })

    // The fresh session can now call report_step and finish the task cleanly.
    const reported = await h.engine.report('step-s2', {
      outcome: 'Done',
      note: 'Spec ready',
      artifactId: null,
    })
    expect(reported.accepted).toBe(true)
    expect(h.engine.get(task.id).status).toBe('done')
  })

  it('sticks interactive and user-turn steps immediately on mcpDisconnected rather than lingering in awaitingUser without report_step', async () => {
    const h = await createUnitEngine(INTERACTIVE_STEP)
    const task = await h.engine.start({
      projectPath: h.dir,
      workflowId: h.workflowId,
      text: 'Design architecture',
      agentId: 'qwen',
      options: { model: 'qwen3-coder' },
    })
    await settle()

    // Agent turn ends with mcpDisconnected on an interactive step -> stuck(start_failed), NOT awaitingUser.
    h.engine.turnEnded('step-s1', { byUser: false, mcpDisconnected: true })
    await settle()
    const stuck1 = h.engine.get(task.id).rounds[0]!
    expect(stuck1.state).toBe('stuck')
    expect(stuck1.stuck?.reason).toBe('start_failed')
    expect(stuck1.awaitingUser).toBeFalsy()

    // Retry opens fresh session step-s2.
    await h.engine.retry(task.id, 'design', null)
    await settle()
    expect(h.created).toHaveLength(2)

    // Even a user-initiated turn ending with mcpDisconnected sticks immediately with start_failed.
    h.engine.turnEnded('step-s2', { byUser: true, mcpDisconnected: true })
    await settle()
    const stuck2 = h.engine.get(task.id).rounds[1]!
    expect(stuck2.state).toBe('stuck')
    expect(stuck2.stuck?.reason).toBe('start_failed')
    expect(stuck2.awaitingUser).toBeFalsy()
  })

  it('wires SessionManager HTTP-MCP fallback to TaskEngine so Qwen Code retry opens a fresh session with the stdio bridge (including concurrent steps)', async () => {
    setLocale('en')
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-qwen-wf-e2e-'))
    dirs.push(dir)
    const repoDir = path.join(dir, 'repo')
    await mkdir(repoDir, { recursive: true })
    const platform: Platform = 'linux'

    const service = new ArtifactService({
      store: {} as ArtifactStore,
      log: () => {},
      appVersion: '0.1.109',
      platform,
      sessionTitle: () => null,
      runningTurn: () => null,
      sessions: {
        info: () => null,
        list: () => [],
        lastReply: async () => null,
        history: async () => [],
        mode: () => null,
        choices: () => [],
        held: () => null,
        agentLabel: (id: AgentId) => id,
      } as unknown as SessionToolsDeps,
      sessionOf: () => null,
      plan: { set: () => {}, forget: () => {} } as unknown as PlanToolsDeps,
      report: { draft: async () => ({ id: 'r1' }) } as unknown as ReportToolsDeps,
    })
    await service.start()
    services.push(service)

    const opens: { acpSessionId: string; mcpServers: AcpMcpServer[] }[] = []
    const acpUsesStdio = new Map<string, boolean>()
    const acpToKettuSession = new Map<string, string>()
    const tokenToKettuSession = new Map<string, string>()
    const promptsByAcpSession = new Map<string, number>()
    let acpSeq = 0
    let engineRef: TaskEngine | null = null

    const app = createAcpAgent({ name: 'Qwen Code' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities: { resume: {}, close: {}, load: {} },
        },
        agentInfo: { name: 'qwen-code', version: '0.32.0' },
      }))
      .onRequest(methods.agent.session.new, (ctx) => {
        const acpSessionId = `qwen-acp-${++acpSeq}`
        const servers = ctx.params.mcpServers ?? []
        opens.push({ acpSessionId, mcpServers: servers })
        const kettu = servers.find((s) => s.name === 'kettu')
        acpUsesStdio.set(acpSessionId, isStdioServer(kettu))
        const token = isStdioServer(kettu)
          ? kettu.env.find((e) => e.name === BRIDGE_ENV.token)?.value
          : isHttpServer(kettu)
            ? kettu.headers.find((h) => h.name === 'Authorization')?.value
            : undefined
        const kettuSessionId = token ? tokenToKettuSession.get(token) : undefined
        if (kettuSessionId) acpToKettuSession.set(acpSessionId, kettuSessionId)
        return { sessionId: acpSessionId, configOptions: qwenRawConfig() }
      })
      .onRequest(methods.agent.session.close, () => ({}))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const sid = ctx.params.sessionId
        promptsByAcpSession.set(sid, (promptsByAcpSession.get(sid) ?? 0) + 1)
        const hasReportStep = acpUsesStdio.get(sid) === true
        await ctx.client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: hasReportStep
                ? 'Connected via stdio bridge and calling report_step'
                : 'Wrote local doc without report_step',
            },
          },
        })
        if (hasReportStep && engineRef) {
          const kettuSessionId = acpToKettuSession.get(sid)
          if (!kettuSessionId) {
            throw new Error(`missing kettuSessionId for ${sid}; opens=${opens.length}`)
          }
          await new Promise((resolve) => setTimeout(resolve, 20))
          const res = await engineRef.report(kettuSessionId, {
            outcome: 'Done',
            note: 'Completed via stdio',
            artifactId: null,
          })
          if (!res.accepted) {
            throw new Error(`report rejected for ${sid}: ${JSON.stringify(res)}`)
          }
          if (res.next.kind === 'pick' && res.facts) {
            const pickRes = await engineRef.pick(
              kettuSessionId,
              res.facts.steps.map((step) => ({
                step: step.id,
                agent: 'qwen',
                model: 'qwen3-coder',
                effort: null,
                reason: 'Continue on Qwen Code with stdio bridge',
              })),
            )
            if (!pickRes.accepted) {
              throw new Error(`pick rejected for ${sid}: ${JSON.stringify(pickRes)}`)
            }
          }
        }
        return { stopReason: 'end_turn' }
      })

    const hooks: ConnectionHooks & {
      agentId: AgentId
      name: string
      home: string
      platform: Platform
    } = {
      agentId: 'qwen',
      name: 'Qwen Code',
      home: dir,
      platform,
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    }
    const connection = AcpConnection.connect(inProcessTransport(app), hooks)
    connections.push(connection)
    const init = await connection.initialize('0.1.109')
    const runtime = { agentId: 'qwen' as AgentId, kettu: true, init, connection }

    const bridgePath = '/opt/kettu/resources/helpers/kettu-mcp-bridge'
    const mcp: SessionMcp = {
      servers: (sessionId, record, _conn, suggests, plan = true, bridge = false) => {
        const servers = service.servers(
          sessionId,
          record.projectPath,
          'all',
          suggests,
          plan,
          false,
          true,
          bridge ? bridgePath : null,
        )
        const kettu = servers.find((s) => s.name === 'kettu')
        const token =
          kettu?.type === 'stdio'
            ? kettu.env.find((e) => e.name === BRIDGE_ENV.token)?.value
            : kettu?.type === 'http'
              ? kettu.headers.find((h) => h.name === 'Authorization')?.value
              : undefined
        if (token) tokenToKettuSession.set(token, sessionId)
        return servers
      },
      hasBridge: () => true,
      library: () => [],
      detached: (sessionId) => service.revoke(sessionId),
      hasConnected: (sessionId) => service.hasSessionConnected(sessionId),
      turnEnded: () => {},
      guide: () => 'Kettu guide',
    }

    const taskHooks: TaskSessionHooksRef = { current: null }
    const sessions = new SessionManager({
      platform,
      agents: {
        has: (id: AgentId) => id === 'qwen',
        name: () => 'Qwen Code',
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: AgentId, config: unknown[]) => config,
        status: () => ({
          id: 'qwen',
          name: 'Qwen Code',
          capabilities: init.capabilities,
          signIn: 'signed-in',
          limits: [],
        }),
        whileOpening: (_agentId: AgentId, start: Promise<unknown>) => start,
        runtime: (id: AgentId) => (id === 'qwen' ? runtime : undefined),
        ensureReady: async () => runtime,
        authRequired: () => {},
        signedIn: () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        find: () => null,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: new ScratchFolders(path.join(dir, 'scratch'), platform),
      file: sessionsFile(dir, () => {}),
      returned: returnedFile(dir, () => {}),
      portOpen: () => true,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      mcp,
      task: taskHooks,
      events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
      settings: () => ({ startModes: {} }) as never,
    })
    managers.push(sessions)
    await sessions.load()

    const library = new WorkflowLibrary({
      dir,
      file: { load: async () => emptyWorkflowsFile(), save: () => {}, flush: async () => {} },
      knownTools: () => ({ mcp: new Set(), skills: new Set() }),
      log: () => {},
    })
    await library.load()
    const wfEntry = await library.add({ kind: 'file', name: 'parallel.yaml', text: PARALLEL_STEPS })
    await library.approve(wfEntry.id, wfEntry.hash)

    const store = new Map<string, TaskRecord>()
    let ids = 0
    const engine = new TaskEngine({
      store: {
        put: async (task) => {
          store.set(task.id, structuredClone(task))
          return null
        },
        all: async () => [...store.values()].map((t) => structuredClone(t)),
        remove: async (taskId) => {
          store.delete(taskId)
          return null
        },
      },
      library,
      sessions: {
        createStep: (params) => sessions.createStep(params),
        send: (sessionId, text, due, opts) => sessions.sendFromKettu(sessionId, text, due, opts),
        cancel: (sessionId) => sessions.cancel(sessionId),
        withdrawPending: (sessionId) => sessions.withdrawPending(sessionId),
        delete: (sessionId) => sessions.delete(sessionId),
        has: (sessionId) => sessions.has(sessionId),
        usesStructuredReport: (sessionId) => sessions.usesStructuredReport(sessionId),
      },
      worktrees: null,
      titleTask: async () => null,
      git: {
        isRepo: async () => false,
        head: async () => null,
        uncommitted: async () => [],
        merging: async () => false,
        conflicts: async () => [],
        merge: async () => ({ merged: true, conflicts: [], error: null }),
        abortMerge: async () => {},
        contains: async () => false,
        snapshot: async () => '',
        changedSince: async () => [],
      },
      documents: {
        written: async () => ({ ok: false, why: 'not_written' }),
        openComments: async () => [],
      },
      resolveProject: async (p) => p,
      agents: () => [makeWorkflowAgent('qwen')],
      optionsOf: (pick): Record<string, string | boolean> =>
        pick.model ? { model: pick.model } : {},
      pickOf: (agentId, values) => ({
        agentId,
        model: typeof values?.model === 'string' ? values.model : 'qwen3-coder',
        effort: null,
      }),
      events: {
        changed: () => {},
        removed: () => {},
        attention: () => {},
        ended: () => {},
      },
      defaultStepAgent: () => ({
        mode: 'pinned',
        agentId: 'qwen',
        model: 'qwen3-coder',
        effort: null,
      }),
      roleHint: async () => null,
      exists: async () => true,
      log: () => {},
      now: () => 1_000,
      random: () => (++ids).toString(16).padStart(12, '0'),
    })
    engineRef = engine
    taskHooks.current = engine
    await engine.load()

    const task = await engine.start({
      projectPath: repoDir,
      workflowId: wfEntry.id,
      text: 'Run Qwen step',
      agentId: 'qwen',
      options: { model: 'qwen3-coder' },
    })

    // Round 1 ("split") opens over HTTP MCP and finishes without connecting.
    await vi.waitFor(() => {
      const round = engine.get(task.id).rounds[0]
      expect(round?.state).toBe('stuck')
    })
    const round1 = engine.get(task.id).rounds[0]!
    expect(round1.stuck).toMatchObject({
      reason: 'start_failed',
      detail: expect.stringContaining('stdio bridge'),
    })
    expect(opens).toHaveLength(1)
    expect(isHttpServer(opens[0]!.mcpServers.find((s) => s.name === 'kettu'))).toBe(true)
    expect(promptsByAcpSession.get('qwen-acp-1')).toBe(1)
    // The step session thread itself also carries a clear warning notice.
    const thread1 = await sessions.open(round1.sessionId!)
    expect(
      thread1.entries.some(
        (e) => e.kind === 'notice' && e.title.includes('Qwen Code did not connect to Kettu MCP'),
      ),
    ).toBe(true)

    // Retrying "split" opens a fresh session (qwen-acp-2) using the fallback stdio bridge, which
    // now has report_step and completes the entire workflow including downstream parallel steps.
    await engine.retry(task.id, 'split', null)
    await vi.waitFor(() => {
      expect(engine.get(task.id).status).toBe('done')
    })

    expect(opens).toHaveLength(4)
    expect(isStdioServer(opens[1]!.mcpServers.find((s) => s.name === 'kettu'))).toBe(true)
    expect(isStdioServer(opens[2]!.mcpServers.find((s) => s.name === 'kettu'))).toBe(true)
    expect(isStdioServer(opens[3]!.mcpServers.find((s) => s.name === 'kettu'))).toBe(true)
    // Original disconnected session was never prompted a second time.
    expect(promptsByAcpSession.get('qwen-acp-1')).toBe(1)

    const rounds = engine.get(task.id).rounds
    expect(rounds[0]?.state).toBe('stopped')
    expect(rounds[1]?.state).toBe('done')
    expect(rounds[1]?.sessionId).not.toBe(round1.sessionId)
  })

  it('marks every concurrent HTTP-MCP session on the same agent version as disconnected when turns complete without connecting', () => {
    const fallback = new McpBridgeFallback()
    const runtime = {
      init: {
        version: '0.32.0',
        protocolVersion: 1,
        capabilities: { mcpHttp: true, mcpStdio: true },
      },
      connection: { kettuMcpDisabled: false },
    } as never
    const httpServer = [
      { type: 'http' as const, name: 'kettu', url: 'http://127.0.0.1:9999/mcp', headers: [] },
    ]
    fallback.noteHanded('step-a', httpServer)
    fallback.noteHanded('step-b', httpServer)

    expect(
      fallback.noteTurnEnded({
        sessionId: 'step-a',
        agentId: 'qwen',
        runtime,
        stopReason: 'end_turn',
        hasConnected: false,
        hasBridge: true,
        log: () => {},
      }),
    ).toBe(true)
    // Second concurrent session on the same version was already handed HTTP before step-a ended.
    expect(
      fallback.noteTurnEnded({
        sessionId: 'step-b',
        agentId: 'qwen',
        runtime,
        stopReason: 'end_turn',
        hasConnected: false,
        hasBridge: true,
        log: () => {},
      }),
    ).toBe(false)

    expect(fallback.didSessionFallBack('step-a')).toBe(true)
    expect(fallback.didSessionFallBack('step-b')).toBe(true)
    expect(fallback.shouldUseBridge('linux', 'qwen', runtime, true)).toBe(true)

    // Handing stdio on a fresh session clears the disconnected flag.
    fallback.noteHanded('step-b', [
      { type: 'stdio', name: 'kettu', command: 'kettu-mcp-bridge', args: [], env: [] },
    ])
    expect(fallback.didSessionFallBack('step-b')).toBe(false)
  })
})
