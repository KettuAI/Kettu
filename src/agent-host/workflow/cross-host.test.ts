// 跨主机 Workflow 节点编排端到端测试：
// 覆盖混合本机/远端流程推进、结构化回报校验与提醒、文档交付与人工审阅、
// 退回重做复用远端会话、并行远端分支不触发本机 Git 冲突、目标机离线等待与上线自动唤醒、
// Full access 权限透传、远端提问同步、取消停止与重启对账恢复。

import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type {
  HostBridgeAnswer,
  HostBridgeCall,
  HostBridgeCreateSessionParams,
  HostBridgeTarget,
  RemoteAgentCatalog,
  RemoteSessionInspect,
} from '@shared/host-dispatch'
import type { AgentId } from '@shared/thread'
import type { StepPick, TaskView } from '@shared/workflow'
import { TaskEngine, type TaskEngineDeps, type TaskSessions, type TaskStepStart } from './engine'
import type { TaskGit } from './git'
import { emptyWorkflowsFile, WorkflowLibrary } from './library'
import { taskRecordOf, type TaskRecord } from './model'
import type { WorkflowAgent } from './picks'
import { parseRemoteStepReport } from './prompts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 本机步骤 -> 远端 mac-studio 构建 -> 本机验收汇总。 */
const HYBRID_WORKFLOW = `format: 1
name: Cross-host build
steps:
  - id: prepare
    name: Prepare
    prompt: Prepare build inputs.
    outcomes:
      - name: Ready
        to: build-remote
  - id: build-remote
    name: Build Remote
    host: mac-studio
    project: /Users/ci/app
    prompt: Build and test on mac-studio.
    outcomes:
      - name: Passed
        to: verify-local
      - name: Failed
        to: prepare
  - id: verify-local
    name: Verify Local
    prompt: Verify the remote build result.
    outcomes:
      - name: Done
        end: done
`

/** 远端文档交付 + 人工审阅（退回后复用远端会话）。 */
const REMOTE_DOC_WORKFLOW = `format: 1
name: Remote doc review
steps:
  - id: draft
    name: Draft Spec
    host: linux-box
    hand_in: document
    you_review: true
    prompt: Write the specification document.
    outcomes:
      - name: Ready
        end: done
`

/** 并行双远端节点 + 本机汇合（验证跨机并行不会创建或合并本机分支）。 */
const PARALLEL_REMOTE_WORKFLOW = `format: 1
name: Parallel remote CI
steps:
  - id: split
    name: Split
    prompt: Split work.
    outcomes:
      - name: Go
        to: [ios-build, linux-test]
  - id: ios-build
    name: iOS Build
    host: mac-studio
    prompt: Build iOS.
    outcomes:
      - name: Done
        to: ship
  - id: linux-test
    name: Linux Test
    host: linux-box
    prompt: Run Linux tests.
    outcomes:
      - name: Done
        to: ship
  - id: ship
    name: Ship
    prompt: Summarize results.
    outcomes:
      - name: Done
        end: done
`

interface FakeRemoteSession {
  hostId: string
  summary: SessionSummary
  prompts: string[]
  lastReply: string | null
  createParams: HostBridgeCreateSessionParams
  stopped: number
}

function makeAgent(id: AgentId, harness: 'claude-code' | 'codex' | 'pi'): WorkflowAgent {
  return {
    id,
    name: id,
    harness,
    disabled: false,
    missing: false,
    account: { kind: 'account', label: 'Pro' },
    apiKey: false,
    kettu: true,
    models: [
      { value: 'sonnet', name: 'Sonnet', note: null, efforts: ['low', 'high'] },
      { value: 'gpt-5', name: 'GPT-5', note: null, efforts: ['medium', 'high'] },
    ],
    efforts: ['low', 'medium', 'high'],
    limits: () => [],
    skills: new Set(),
    mcp: new Set(),
  }
}

function createFakeHostSummary(
  id: string,
  agentId: AgentId,
  projectPath: string,
  status: SessionSummary['status'] = 'running',
): SessionSummary {
  return {
    id,
    agentId,
    projectPath,
    scratch: projectPath === '',
    title: id,
    status,
    attention: 'none',
    permissionCount: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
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
  }
}

async function setupHarness(
  yamlText: string,
  options?: {
    targets?: HostBridgeTarget[]
    gitRepo?: boolean
  },
) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-wf-xhost-'))
  dirs.push(dir)
  let clock = 10_000
  let seq = 1
  const stored = new Map<string, TaskRecord>()
  const createdLocal: { id: string; params: TaskStepStart }[] = []
  const localMessages: { sessionId: string; text: string }[] = []
  const localCancelled: string[] = []
  const localDeleted: string[] = []
  const localAlive = new Set<string>()
  const remoteDocs: { artifactId: string; title: string; content: string; version: number }[] = []
  const worktreesCreated: string[] = []
  const bridgeEventsLog: boolean[] = []

  const targets: HostBridgeTarget[] = options?.targets ?? [
    {
      hostId: 'host-mac-0001',
      name: 'mac-studio',
      platform: 'darwin',
      online: true,
      self: false,
      projects: [{ path: '/Users/ci/app', name: 'app' }],
      agents: [
        {
          id: 'claude-code',
          name: 'Claude Code',
          harnessId: 'claude-code',
          harnessName: 'Claude Code',
          ready: true,
          status: 'ready',
          mcp: true,
        },
      ],
      load: null,
    },
    {
      hostId: 'host-linux-0002',
      name: 'linux-box',
      platform: 'linux',
      online: true,
      self: false,
      projects: [{ path: '/srv/work/project', name: 'project' }],
      agents: [
        {
          id: 'codex',
          name: 'Codex',
          harnessId: 'codex',
          harnessName: 'Codex',
          ready: true,
          status: 'ready',
          mcp: true,
        },
      ],
      load: null,
    },
  ]

  const remoteSessions = new Map<string, FakeRemoteSession>()
  const bridgeCalls: HostBridgeCall[] = []

  const libraryFile = {
    data: emptyWorkflowsFile(),
    load: async () => structuredClone(libraryFile.data),
    save: (next: ReturnType<typeof emptyWorkflowsFile>) => {
      libraryFile.data = structuredClone(next)
    },
    flush: async () => {},
  }
  const library = new WorkflowLibrary({
    dir: path.join(dir, 'workflows'),
    file: libraryFile,
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log: () => {},
    now: () => clock,
  })
  await library.load()
  const added = await library.add({ kind: 'file', name: 'test.yaml', text: yamlText })
  await library.approve(added.id, added.hash)

  const localSessions: TaskSessions = {
    createStep: async (params) => {
      const id = `local-s-${seq++}`
      localAlive.add(id)
      createdLocal.push({ id, params })
      return createFakeHostSummary(id, params.agentId, params.projectPath, 'running')
    },
    send: async (sessionId, text) => {
      localMessages.push({ sessionId, text })
      return 'sent'
    },
    cancel: async (sessionId) => {
      localCancelled.push(sessionId)
    },
    withdrawPending: () => {},
    delete: async (sessionId) => {
      localAlive.delete(sessionId)
      localDeleted.push(sessionId)
    },
    has: (sessionId) => localAlive.has(sessionId),
  }

  const git: TaskGit = {
    isRepo: async () => Boolean(options?.gitRepo),
    head: async () => 'deadbeef',
    uncommitted: async () => [],
    merging: async () => false,
    conflicts: async () => [],
    contains: async () => true,
    merge: async () => ({ merged: true, conflicts: [], error: null }),
  }

  const remoteCall = async (call: HostBridgeCall): Promise<HostBridgeAnswer> => {
    bridgeCalls.push(call)
    if (call.kind === 'list_targets') {
      return { ok: true, data: structuredClone(targets) }
    }
    const target = targets.find((t) => t.hostId === call.hostId)
    if (!target || !target.online) {
      return { ok: false, code: 'offline', message: `Host ${call.hostId} is offline` }
    }
    if (call.kind === 'list_agents') {
      const catalog: RemoteAgentCatalog = {
        agents: target.agents.map((a) => ({
          id: a.id,
          name: a.name,
          harnessId: a.harnessId,
          harnessName: a.harnessName,
          status: a.status,
          offersFullAccess: true,
          models: null,
          efforts: null,
        })),
        roles: [],
      }
      return { ok: true, data: catalog }
    }
    if (call.kind === 'create_session') {
      const id = `remote-s-${seq++}`
      const promptText =
        call.params.prompt?.map((p) => (p.type === 'text' ? p.text : '')).join('\n') ?? ''
      const summary = createFakeHostSummary(
        id,
        call.params.agentId,
        call.params.projectPath ?? '',
        'running',
      )
      remoteSessions.set(`${call.hostId}:${id}`, {
        hostId: call.hostId,
        summary,
        prompts: [promptText],
        lastReply: null,
        createParams: call.params,
        stopped: 0,
      })
      return { ok: true, data: structuredClone(summary) }
    }
    if (call.kind === 'inspect_session') {
      const rec = remoteSessions.get(`${call.hostId}:${call.sessionId}`)
      if (!rec) return { ok: false, code: 'not_found', message: 'not found' }
      const data: RemoteSessionInspect = {
        summary: structuredClone(rec.summary),
        lastReply: rec.lastReply,
        mode: null,
        choices: { model: null, effort: null },
        held: false,
      }
      return { ok: true, data }
    }
    if (call.kind === 'send_session') {
      const rec = remoteSessions.get(`${call.hostId}:${call.sessionId}`)
      if (!rec) return { ok: false, code: 'not_found', message: 'not found' }
      rec.prompts.push(call.text)
      rec.summary.status = 'running'
      rec.summary.updatedAt = ++clock
      return { ok: true, data: { delivered: 'sent' } }
    }
    if (call.kind === 'stop_session') {
      const rec = remoteSessions.get(`${call.hostId}:${call.sessionId}`)
      if (rec) {
        rec.stopped++
        rec.summary.status = 'ready'
      }
      return { ok: true, data: { stoppedTurn: true } }
    }
    return { ok: false, code: 'failed', message: `Unsupported call ${call.kind}` }
  }

  const changed: TaskView[] = []
  const deps: TaskEngineDeps = {
    store: {
      put: async (task) => {
        stored.set(task.id, structuredClone(task))
        return null
      },
      all: async () => [...stored.values()].map((t) => structuredClone(t)),
      remove: async (taskId) => {
        stored.delete(taskId)
        return null
      },
    },
    library,
    sessions: localSessions,
    titleTask: async () => null,
    worktrees: options?.gitRepo
      ? {
          create: async (projectPath, request) => {
            const branch = request.branch ?? `task-${seq++}`
            worktreesCreated.push(branch)
            return {
              path: path.join(projectPath, '.wt', branch),
              branch,
              base: request.base,
              baseOid: 'deadbeef',
            }
          },
          remove: async () => {},
        }
      : null,
    git,
    documents: {
      written: async () => ({ ok: false, why: 'not_found' }),
      openComments: async () => [],
      createFromRemote: async ({ title, content }) => {
        const artifactId = `art_remote_${seq++}`
        const doc = { artifactId, version: 1, title, content }
        remoteDocs.push(doc)
        return { artifactId, version: 1, title }
      },
    },
    resolveProject: async (value) => value,
    agents: () => [makeAgent('claude-code', 'claude-code'), makeAgent('codex', 'codex')],
    optionsOf: (pick: StepPick) => ({
      ...(pick.model ? { model: pick.model } : {}),
      ...(pick.effort ? { effort: pick.effort } : {}),
    }),
    pickOf: (agentId, values) => ({
      agentId,
      model: typeof values.model === 'string' ? values.model : null,
      effort: typeof values.effort === 'string' ? values.effort : null,
    }),
    events: {
      changed: (view) => changed.push(view),
      removed: () => {},
      attention: () => {},
    },
    remote: {
      selfHostId: () => 'host-local-self',
      selfHostName: () => 'my-macbook',
      call: remoteCall,
      onEventsNeeded: (needed) => bridgeEventsLog.push(needed),
    },
    log: () => {},
    now: () => ++clock,
    random: () => `${(seq++).toString(16).padStart(12, '0')}`,
  }

  const engine = new TaskEngine(deps)

  /** 模拟远端会话完成当前轮次并推送 session_update 事件。 */
  const finishRemoteTurn = async (hostId: string, sessionId: string, reply: string) => {
    const rec = remoteSessions.get(`${hostId}:${sessionId}`)
    if (!rec) throw new Error(`Missing fake remote session ${hostId}:${sessionId}`)
    rec.lastReply = reply
    rec.summary.status = 'ready'
    rec.summary.permissionCount = 0
    rec.summary.lastTurn = { reason: 'end_turn', endedAt: ++clock }
    engine.onRemoteEvent({
      kind: 'session_update',
      hostId,
      summary: structuredClone(rec.summary),
    })
    await flush()
  }

  const flush = async () => {
    for (let i = 0; i < 8; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  return {
    engine,
    deps,
    workflowId: added.id,
    targets,
    stored,
    createdLocal,
    localMessages,
    localCancelled,
    localDeleted,
    remoteSessions,
    remoteDocs,
    worktreesCreated,
    bridgeCalls,
    bridgeEventsLog,
    changed,
    finishRemoteTurn,
    flush,
  }
}

describe('parseRemoteStepReport', () => {
  it('parses the last kettu-step-report fenced JSON block with deliverables and document', () => {
    const reply = [
      'Earlier notes...',
      '```kettu-step-report',
      '{"outcome": "Draft", "note": "old"}',
      '```',
      'Final result:',
      '```kettu-step-report',
      JSON.stringify({
        outcome: 'Passed',
        note: 'All 42 tests green.',
        document: { title: 'Spec', content: '# Spec\n\nDetails' },
        deliverables: [{ title: 'IPA', detail: 'arm64', path: '/Users/ci/app/build.ipa' }],
      }),
      '```',
    ].join('\n')
    const parsed = parseRemoteStepReport(reply)
    expect(parsed).toEqual({
      ok: true,
      outcome: 'Passed',
      note: 'All 42 tests green.',
      document: { title: 'Spec', content: '# Spec\n\nDetails' },
      deliverables: [
        { kind: 'file', title: 'IPA', detail: 'arm64', path: '/Users/ci/app/build.ipa' },
      ],
    })
  })

  it('reports missing or malformed blocks cleanly', () => {
    expect(parseRemoteStepReport('Just plain prose')).toMatchObject({
      ok: false,
      reason: 'missing',
    })
    expect(parseRemoteStepReport('```kettu-step-report\n{bad json\n```')).toMatchObject({
      ok: false,
      reason: 'invalid',
    })
  })
})

describe('TaskEngine cross-host workflow orchestration', () => {
  it('runs a hybrid workflow: local -> remote (with Full access) -> local end-to-end', async () => {
    const h = await setupHarness(HYBRID_WORKFLOW)
    const started = await h.engine.start({
      projectPath: '/Users/dev/project',
      workflowId: h.workflowId,
      text: 'Build and ship across hosts',
      pace: 'balanced',
      agentId: 'claude-code',
      options: {},
      permissionMode: 'full-access',
    })
    await h.flush()

    // 第一步在本机启动
    expect(h.createdLocal).toHaveLength(1)
    const firstSessionId = h.createdLocal[0]!.id
    // 上报第一步完成；因为下一步是远端步骤，不强迫本机调用 pick_step_agents
    const report1 = await h.engine.report(firstSessionId, {
      outcome: 'Ready',
      note: 'Prepared build scripts.',
      artifactId: null,
    })
    expect(report1.accepted).toBe(true)
    expect(report1.next).toEqual({ kind: 'start', steps: ['build-remote'] })
    await h.flush()

    // 第二步已在 mac-studio 上创建远端会话，并透传 Full access（bypassPermissions）
    expect(h.remoteSessions.size).toBe(1)
    const remoteSession = [...h.remoteSessions.values()][0]!
    expect(remoteSession.hostId).toBe('host-mac-0001')
    expect(remoteSession.createParams.projectPath).toBe('/Users/ci/app')
    expect(remoteSession.createParams.options?.mode).toBe('bypassPermissions')
    expect(remoteSession.createParams.remoteStartedBy).toMatchObject({
      hostId: 'host-local-self',
      hostName: 'my-macbook',
    })
    expect(h.bridgeEventsLog.at(-1)).toBe(true)

    const midView = h.engine.get(started.id)
    const remoteRound = midView.rounds.find((r) => r.stepId === 'build-remote')!
    expect(remoteRound.hostId).toBe('host-mac-0001')
    expect(remoteRound.hostName).toBe('mac-studio')
    expect(remoteRound.projectPath).toBe('/Users/ci/app')

    // 远端步骤提交结构化回报块（含远端交付文件，不在本机 fs 报错）
    await h.finishRemoteTurn(
      'host-mac-0001',
      remoteSession.summary.id,
      'Build succeeded!\n```kettu-step-report\n' +
        JSON.stringify({
          outcome: 'Passed',
          note: 'Archive built on mac-studio.',
          deliverables: [{ title: 'App.ipa', path: '/Users/ci/app/App.ipa' }],
        }) +
        '\n```',
    )

    // 自动推进回本机第三步（由远端交棒，自动选本机允许的就绪 Agent）
    expect(h.createdLocal).toHaveLength(2)
    const verifySessionId = h.createdLocal[1]!.id
    const report3 = await h.engine.report(verifySessionId, {
      outcome: 'Done',
      note: 'Verified remote build artifact.',
      artifactId: null,
    })
    expect(report3.accepted).toBe(true)
    expect(report3.next).toEqual({ kind: 'end', end: 'done' })

    const finalView = h.engine.get(started.id)
    expect(finalView.status).toBe('done')
    expect(finalView.deliverables).toEqual(
      expect.arrayContaining([
        { kind: 'file', title: 'App.ipa', detail: null, path: '/Users/ci/app/App.ipa' },
      ]),
    )
    // 全部结束后自动关闭跨机事件监听
    expect(h.bridgeEventsLog.at(-1)).toBe(false)
  })

  it('reminds once on missing/invalid remote report, accepts corrected report, or sticks on second miss', async () => {
    const h = await setupHarness(REMOTE_DOC_WORKFLOW)
    const started = await h.engine.start({
      projectPath: '/Users/dev/project',
      workflowId: h.workflowId,
      text: 'Write spec on linux-box',
      pace: 'balanced',
      agentId: 'claude-code',
      options: {},
    })
    await h.flush()

    const remote = [...h.remoteSessions.values()][0]!
    expect(remote.hostId).toBe('host-linux-0002')
    // 未显式写 project，自动按本机目录名匹配 /srv/work/project
    expect(remote.createParams.projectPath).toBe('/srv/work/project')

    // 第一次未带回报块 -> 主控机通过 send_session 发一次提醒
    await h.finishRemoteTurn(
      'host-linux-0002',
      remote.summary.id,
      'I wrote something without block',
    )
    expect(remote.prompts).toHaveLength(2)
    expect(remote.prompts[1]).toContain('kettu-step-report')
    expect(h.engine.get(started.id).rounds[0]!.state).toBe('working')

    // 第二次仍然缺 document -> 进入 no_report stuck
    await h.finishRemoteTurn(
      'host-linux-0002',
      remote.summary.id,
      '```kettu-step-report\n{"outcome": "Ready", "note": "forgot doc"}\n```',
    )
    const stuckView = h.engine.get(started.id)
    expect(stuckView.rounds[0]!.state).toBe('stuck')
    expect(stuckView.rounds[0]!.stuck?.reason).toBe('no_report')

    // 用户点重试并补充说明 -> 重新向远端会话发送提醒，提交含 document 的合法回报 -> 进入人工审阅
    await h.engine.retry(started.id, 'draft', 'Please include full markdown in document.')
    await h.flush()
    expect(remote.prompts).toHaveLength(3)
    expect(remote.prompts[2]).toContain('Please include full markdown in document.')

    await h.finishRemoteTurn(
      'host-linux-0002',
      remote.summary.id,
      '```kettu-step-report\n' +
        JSON.stringify({
          outcome: 'Ready',
          note: 'Spec drafted.',
          document: { title: 'Remote Spec', content: '# Remote Spec\n\nComplete.' },
        }) +
        '\n```',
    )

    // 远端文档已落盘为本机 document artifact 并进入 reviewing 状态
    expect(h.remoteDocs).toHaveLength(1)
    expect(h.remoteDocs[0]!.title).toBe('Remote Spec')
    const reviewing = h.engine.get(started.id)
    expect(reviewing.rounds[0]!.state).toBe('reviewing')
    expect(reviewing.rounds[0]!.document?.artifactId).toBe(h.remoteDocs[0]!.artifactId)

    // 人工退回 -> 复用同一远端会话并发送 againPrompt
    await h.engine.review(started.id, reviewing.rounds[0]!.id, false, 'Add rollout section.')
    await h.flush()
    expect(h.remoteSessions.size).toBe(1)
    expect(remote.prompts).toHaveLength(4)
    expect(remote.prompts[3]).toContain('Add rollout section.')

    // 再次提交并批准 -> 任务完成
    await h.finishRemoteTurn(
      'host-linux-0002',
      remote.summary.id,
      '```kettu-step-report\n' +
        JSON.stringify({
          outcome: 'Ready',
          note: 'Added rollout section.',
          document: { title: 'Remote Spec v2', content: '# Remote Spec\n\n## Rollout' },
        }) +
        '\n```',
    )
    const reviewing2 = h.engine.get(started.id)
    const round2 = reviewing2.rounds.find((r) => r.n === 2)!
    expect(round2.state).toBe('reviewing')
    const done = await h.engine.review(started.id, round2.id, true, null)
    expect(done.status).toBe('done')
  })

  it('waits on host_offline and wakes automatically when host_online arrives', async () => {
    const h = await setupHarness(REMOTE_DOC_WORKFLOW)
    // 启动前目标机离线
    h.targets[1]!.online = false

    const started = await h.engine.start({
      projectPath: '/Users/dev/project',
      workflowId: h.workflowId,
      text: 'Wait for linux-box',
      pace: 'quick',
      agentId: 'claude-code',
      options: {},
    })
    await h.flush()

    expect(h.remoteSessions.size).toBe(0)
    expect(started.waiting).toHaveLength(1)
    expect(started.waiting[0]!.blocked).toEqual({
      kind: 'host_offline',
      host: 'linux-box',
      hostId: 'host-linux-0002',
    })
    // 保持监听远端上线事件
    expect(h.bridgeEventsLog.at(-1)).toBe(true)

    // 主机重新上线 -> 自动唤醒启动
    h.targets[1]!.online = true
    h.engine.onRemoteEvent({
      kind: 'host_online',
      hostId: 'host-linux-0002',
      hostName: 'linux-box',
    })
    await h.flush()

    expect(h.remoteSessions.size).toBe(1)
    const view = h.engine.get(started.id)
    expect(view.waiting).toHaveLength(0)
    expect(view.rounds[0]!.state).toBe('working')
    expect(view.rounds[0]!.hostId).toBe('host-linux-0002')
  })

  it('runs parallel remote branches without creating local git branch worktrees and joins cleanly', async () => {
    const h = await setupHarness(PARALLEL_REMOTE_WORKFLOW, { gitRepo: true })
    const started = await h.engine.start({
      projectPath: '/Users/dev/project',
      workflowId: h.workflowId,
      text: 'Run parallel CI across two hosts',
      pace: 'balanced',
      agentId: 'claude-code',
      options: {},
    })
    await h.flush()
    // 只有任务主分支创建了一个本机 worktree
    expect(h.worktreesCreated).toHaveLength(1)

    const splitSession = h.createdLocal[0]!.id
    await h.engine.report(splitSession, { outcome: 'Go', note: 'Split done.', artifactId: null })
    await h.flush()

    // 两个远端分支并发启动，未在本机额外建分支 worktree
    expect(h.remoteSessions.size).toBe(2)
    expect(h.worktreesCreated).toHaveLength(1)

    const [firstRemote, secondRemote] = [...h.remoteSessions.values()]
    await h.finishRemoteTurn(
      firstRemote!.hostId,
      firstRemote!.summary.id,
      '```kettu-step-report\n{"outcome": "Done", "note": "Branch 1 ok"}\n```',
    )
    // 只完成一条分支时汇合步骤尚不启动
    expect(h.createdLocal).toHaveLength(1)

    await h.finishRemoteTurn(
      secondRemote!.hostId,
      secondRemote!.summary.id,
      '```kettu-step-report\n{"outcome": "Done", "note": "Branch 2 ok"}\n```',
    )
    // 两条远端分支都完成后，本机 ship 汇合步骤自动启动
    expect(h.createdLocal).toHaveLength(2)
    const shipSession = h.createdLocal[1]!.id
    await h.engine.report(shipSession, { outcome: 'Done', note: 'Shipped.', artifactId: null })
    expect(h.engine.get(started.id).status).toBe('done')
  })

  it('tracks remote asking state, forwards notes, stops remote sessions on cancel, and preserves remote history on delete', async () => {
    const h = await setupHarness(REMOTE_DOC_WORKFLOW)
    const started = await h.engine.start({
      projectPath: '/Users/dev/project',
      workflowId: h.workflowId,
      text: 'Interactive remote step',
      pace: 'balanced',
      agentId: 'claude-code',
      options: {},
    })
    await h.flush()

    const remote = [...h.remoteSessions.values()][0]!
    // 远端会话进入 awaiting_permission -> asking 进入「需要你」并携带远端坐标
    remote.summary.status = 'awaiting_permission'
    remote.summary.permissionCount = 1
    h.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-linux-0002',
      summary: structuredClone(remote.summary),
    })
    await h.flush()

    const askingView = h.engine.get(started.id)
    expect(askingView.needs).toEqual([
      {
        kind: 'asking',
        stepId: 'draft',
        roundId: askingView.rounds[0]!.id,
        sessionId: remote.summary.id,
        hostId: 'host-linux-0002',
        hostName: 'linux-box',
        projectPath: '/srv/work/project',
      },
    ])

    // 发送任务补充笔记 -> 透传到远端会话
    await h.engine.note(started.id, 'Focus on mobile API.')
    await h.flush()
    expect(remote.prompts.at(-1)).toContain('Focus on mobile API.')

    // 取消任务 -> 调远端 stop_session，并关闭跨机事件监听
    const cancelled = await h.engine.cancel(started.id)
    expect(cancelled.status).toBe('cancelled')
    expect(remote.stopped).toBe(1)
    expect(h.bridgeEventsLog.at(-1)).toBe(false)

    // 删除任务 -> 不删除远端历史会话
    await h.engine.delete(started.id)
    expect(h.bridgeCalls.some((c) => c.kind === 'archive_session')).toBe(false)
    expect(h.localDeleted).toHaveLength(0)
  })

  it('reconciles active remote rounds after host restart via load()', async () => {
    const h = await setupHarness(REMOTE_DOC_WORKFLOW)
    const started = await h.engine.start({
      projectPath: '/Users/dev/project',
      workflowId: h.workflowId,
      text: 'Survive restart',
      pace: 'balanced',
      agentId: 'claude-code',
      options: {},
    })
    await h.flush()

    const remote = [...h.remoteSessions.values()][0]!
    // 模拟重启期间远端已完成并写好了回报块
    const persisted = h.stored.get(started.id)!
    expect(taskRecordOf(persisted)).not.toBeNull()
    remote.summary.status = 'ready'
    remote.lastReply =
      '```kettu-step-report\n' +
      JSON.stringify({
        outcome: 'Ready',
        note: 'Finished while coordinator restarted.',
        document: { title: 'Recovered Spec', content: '# Recovered' },
      }) +
      '\n```'

    h.engine.close()
    const reloaded = new TaskEngine(h.deps)
    await reloaded.load()
    await h.flush()

    const recoveredView = reloaded.get(started.id)
    expect(recoveredView.rounds[0]!.state).toBe('reviewing')
    expect(recoveredView.rounds[0]!.document?.title).toBe('Recovered Spec')
    reloaded.close()
  })

  it('allows overriding an unknown remote host via pinStep to an online paired host', async () => {
    const unknownYaml = REMOTE_DOC_WORKFLOW.replace('host: linux-box', 'host: missing-host')
    const h = await setupHarness(unknownYaml)
    const started = await h.engine.start({
      projectPath: '/Users/dev/project',
      workflowId: h.workflowId,
      text: 'Pin another host',
      pace: 'balanced',
      agentId: 'claude-code',
      options: {},
    })
    await h.flush()

    expect(started.waiting[0]!.blocked).toEqual({ kind: 'host_unknown', host: 'missing-host' })

    // 通过任务级 Pin 覆写到在线主机 mac-studio -> 立即启动
    await h.engine.pinStep(started.id, 'draft', {
      agentId: 'claude-code',
      model: null,
      effort: null,
      host: 'mac-studio',
      project: '/Users/ci/app',
    })
    await h.flush()

    const pinnedView = h.engine.get(started.id)
    expect(pinnedView.waiting).toHaveLength(0)
    expect(pinnedView.rounds[0]!.hostId).toBe('host-mac-0001')
    expect(pinnedView.rounds[0]!.hostName).toBe('mac-studio')
    expect(pinnedView.rounds[0]!.projectPath).toBe('/Users/ci/app')
  })
})
