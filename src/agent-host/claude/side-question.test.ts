import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentId, PatchBatch, SideChatView } from '@shared/thread'
import type { AgentManager } from '../agents'
import { CLAUDE_CODE } from '../catalog'
import { Diagnostics } from '../diagnostics'
import type { HostedContext } from '../driver'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { NATIVE_SIDE_BOUNDARY, nativeSidePrompt, questionText } from '../side-chat'
import { returnedFile, sessionsFile } from '../storage'
import { FakeChild, FakeClaudeSdk } from '../testing/fake-claude-sdk'
import { claudeSdkDriver } from './driver'

async function until(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('Claude native side-chat boundary framing', () => {
  let tmpDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-claude-side-'))
    projectDir = path.join(tmpDir, 'project')
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      manager.shutdown()
      await manager.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('stores only the raw user question in sideChat entries while framing askSideQuestion payloads', async () => {
    const sdkDir = path.join(tmpDir, 'sdk')
    await mkdir(sdkDir, { recursive: true })
    const entry = path.join(sdkDir, 'sdk.mjs')
    await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.314' }))

    const sdk = new FakeClaudeSdk()
    sdk.script = (query) => query.running()
    sdk.sideAnswer = { response: 'Yes, you can continue there.', synthetic: false }

    const context: HostedContext = {
      def: CLAUDE_CODE,
      hooks: {
        traffic: () => {},
        account: () => {},
        signInEnds: () => {},
        ignored: () => {},
        log: () => {},
      },
      spec: {
        command: entry,
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude' },
        shell: false,
        display: { command: entry, args: [], env: {} },
      },
      env: { PATH: '/usr/bin', HOME: tmpDir },
      cliVersion: '2.1.345',
      claudeSettingsDir: path.join(tmpDir, 'claude-settings'),
      spawn: () => new FakeChild() as never,
    }
    const connection = claudeSdkDriver(async () => sdk).connect(context)
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'claude-code' as AgentId, init, connection }

    let latestSide: SideChatView | undefined
    let latestStatus: string | undefined
    const events = new Proxy({} as SessionEvents, {
      get: (_target, name) => {
        if (name === 'patches') {
          return (batch: PatchBatch) => {
            for (const patch of batch.patches) {
              if (patch.op === 'session.update') {
                if (patch.changes.sideChat !== undefined) latestSide = patch.changes.sideChat
                if (patch.changes.status !== undefined) latestStatus = patch.changes.status
              }
            }
          }
        }
        return () => {}
      },
    })

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: (id: AgentId) => id === 'claude-code',
        ids: () => ['claude-code'],
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_id: AgentId, config: unknown[]) => config,
        status: () => ({
          state: 'ready',
          registered: true,
          capabilities: init.capabilities,
          limits: [],
        }),
        whileOpening: (_id: AgentId, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Claude Code',
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(tmpDir, () => {}),
      returned: returnedFile(tmpDir, () => {}),
      portOpen: () => true,
      threads: null,
      git: () => null,
      settings: () => ({ startModes: {} }) as never,
      events,
      diagnostics: new Diagnostics(),
      reportsDir: path.join(tmpDir, 'reports'),
      now: () => 10_000,
    })
    managers.push(sessions)

    const created = await sessions.create({ agentId: 'claude-code', projectPath: projectDir })
    await sessions.watch(created.id, 'p1')

    // Start an active main turn whose user question has not been answered yet.
    await sessions.prompt(created.id, [{ type: 'text', text: 'Are all pull requests merged yet?' }])
    await until(() => sdk.queries.length === 1 && sdk.last.inputs.length === 1)
    const query = sdk.last
    const beforeSnapshot = await sessions.snapshot(created.id)
    const mainEntriesBefore = beforeSnapshot.entries
    const mainInputsBefore = [...query.inputs]

    // Ask an independent side question while the main turn is still running.
    const rawQuestion = 'Can this project resume on another computer?'
    await sessions.sideAsk(created.id, rawQuestion, null, null)
    await until(() => latestSide?.entries[0]?.status === 'answered')

    const afterFirst = await sessions.snapshot(created.id)
    expect(afterFirst.session.sideChat?.entries[0]).toMatchObject({
      question: rawQuestion,
      quote: null,
      route: 'claude',
      status: 'answered',
      answer: 'Yes, you can continue there.',
    })
    expect(afterFirst.session.sideChat?.entries[0]?.question).not.toContain(NATIVE_SIDE_BOUNDARY)
    expect(afterFirst.entries).toEqual(mainEntriesBefore)
    expect(query.inputs).toEqual(mainInputsBefore)
    expect(sdk.queries).toHaveLength(1)

    const sideCalls = () => query.calls.filter((call) => call.method === 'askSideQuestion')
    expect(sideCalls()).toEqual([
      {
        method: 'askSideQuestion',
        args: [nativeSidePrompt(rawQuestion), null],
      },
    ])

    // Ask a follow-up with a quote: stored entry stays raw and history carries clean prior turns.
    sdk.sideAnswer = { response: 'Only the git repo and credentials.', synthetic: false }
    const followUp = 'What needs to be synced?'
    const quote = 'opening the same repository'
    await sessions.sideAsk(created.id, followUp, quote, null)
    await until(() => latestSide?.entries[1]?.status === 'answered')

    const afterSecond = await sessions.snapshot(created.id)
    expect(afterSecond.session.sideChat?.entries[1]).toMatchObject({
      question: followUp,
      quote,
      route: 'claude',
      status: 'answered',
      answer: 'Only the git repo and credentials.',
    })
    expect(afterSecond.entries).toEqual(mainEntriesBefore)
    expect(query.inputs).toEqual(mainInputsBefore)
    expect(sideCalls()[1]).toEqual({
      method: 'askSideQuestion',
      args: [
        nativeSidePrompt(questionText(followUp, quote)),
        [{ question: rawQuestion, response: 'Yes, you can continue there.' }],
      ],
    })

    query.finish()
    await until(() => latestStatus === 'ready')
  })
})
