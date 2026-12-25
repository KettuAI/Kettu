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
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import type { AgentProviderManager } from '../providers/manager'
import { NATIVE_SIDE_BOUNDARY, nativeSidePrompt, questionText } from '../side-chat'
import { returnedFile, sessionsFile } from '../storage'
import { FakeChild, FakeClaudeSdk } from '../testing/fake-claude-sdk'
import { claudeSdkDriver } from './driver'

async function until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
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

  it('propagates parent and overridden Claude Code effort levels across native side chat and model-switched forks (#7481)', async () => {
    const sdkDir = path.join(tmpDir, 'sdk-effort')
    await mkdir(sdkDir, { recursive: true })
    const entry = path.join(sdkDir, 'sdk.mjs')
    await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.314' }))

    const sdk = new FakeClaudeSdk()
    sdk.init = {
      ...sdk.init,
      models: [
        {
          value: 'default',
          resolvedModel: 'claude-opus-4-7',
          displayName: 'Default (recommended)',
          description: 'Opus 4.7',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'opus',
          resolvedModel: 'claude-opus-4-7',
          displayName: 'Opus 4.7',
          description: 'Opus 4.7',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'sonnet',
          resolvedModel: 'claude-sonnet-4-6',
          displayName: 'Sonnet 4.6',
          description: 'Sonnet 4.6',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'max'],
        },
      ],
    }
    sdk.sideAnswer = { response: 'Native answer.', synthetic: false }
    sdk.script = (query) => {
      query.running()
      query.emit({
        type: 'assistant',
        message: {
          id: `msg_${query.inputs.length}`,
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Forked answer.' }],
        },
        parent_tool_use_id: null,
        uuid: `uuid-${query.inputs.length}`,
        session_id: query.sessionId,
      })
      query.finish()
    }

    const context: HostedContext = {
      def: CLAUDE_CODE,
      hooks: {
        traffic: () => {},
        account: () => {},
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
      claudeSettingsDir: path.join(tmpDir, 'claude-settings-effort'),
      spawn: () => new FakeChild() as never,
    }
    const connection = claudeSdkDriver(async () => sdk).connect(context)
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'claude-code' as AgentId, init, connection }

    let latestSide: SideChatView | undefined
    const events = new Proxy({} as SessionEvents, {
      get: (_target, name) => {
        if (name === 'patches') {
          return (batch: PatchBatch) => {
            for (const patch of batch.patches) {
              if (patch.op === 'session.update' && patch.changes.sideChat !== undefined) {
                latestSide = patch.changes.sideChat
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
      now: () => 20_000,
    })
    managers.push(sessions)

    const created = await sessions.create({ agentId: 'claude-code', projectPath: projectDir })
    await sessions.watch(created.id, 'p1')
    // Lower parent session effort on Opus 4.7 to Low.
    await sessions.setConfigOption(created.id, 'effort', 'low')

    // 1. Matching effort ('low') stays on native askSideQuestion without spawning a fork.
    await sessions.sideAsk(created.id, 'Check effort', null, null, 'queue', undefined, {
      effort: 'low',
    })
    await until(() => latestSide?.entries[0]?.status === 'answered')
    expect(sdk.queries).toHaveLength(1)
    expect(latestSide?.entries[0]?.route).toBe('claude')
    expect(latestSide?.entries[0]?.answeredModel).toBe('claude-opus-4-7')

    // 2. Switching side-chat model to Sonnet 4.6 without explicit effort inherits parent Low via fork.
    await sessions.sideAsk(created.id, 'Use sonnet', null, null, 'queue', undefined, {
      model: 'sonnet',
    })
    await until(() => latestSide?.entries[1]?.status === 'answered')
    expect(sdk.queries).toHaveLength(2)
    expect(latestSide?.entries[1]?.answeredModel).toBe('claude-sonnet-4-6')
    const inheritedFork = sdk.queries[1]!
    expect(inheritedFork.calls.find((c) => c.method === 'setModel')?.args).toEqual(['sonnet'])
    expect(
      inheritedFork.calls.some(
        (c) =>
          c.method === 'applyFlagSettings' &&
          (c.args[0] as { effortLevel?: string } | undefined)?.effortLevel === 'low',
      ),
    ).toBe(true)

    // 3. Explicit effort override ('max') on same model forks and sends effortLevel: 'max'.
    await sessions.sideAsk(created.id, 'Think harder', null, null, 'queue', undefined, {
      effort: 'max',
    })
    await until(() => latestSide?.entries[2]?.status === 'answered')
    expect(sdk.queries).toHaveLength(3)
    const maxFork = sdk.queries[2]!
    expect(
      maxFork.calls.some(
        (c) =>
          c.method === 'applyFlagSettings' &&
          (c.args[0] as { effortLevel?: string } | undefined)?.effortLevel === 'max',
      ),
    ).toBe(true)

    // 4. Parent effort at Xhigh + side-chat switch to Sonnet 4.6 (no xhigh) clamps cleanly without
    // sending unsupported 'xhigh' to Sonnet 4.6.
    await sessions.setConfigOption(created.id, 'effort', 'xhigh')
    await sessions.sideAsk(created.id, 'Clamp xhigh', null, null, 'queue', undefined, {
      model: 'sonnet',
    })
    await until(() => latestSide?.entries[3]?.status === 'answered')
    expect(sdk.queries).toHaveLength(4)
    const clampedFork = sdk.queries[3]!
    expect(clampedFork.calls.find((c) => c.method === 'setModel')?.args).toEqual(['sonnet'])
    expect(
      clampedFork.calls.some(
        (c) =>
          c.method === 'applyFlagSettings' &&
          (c.args[0] as { effortLevel?: string } | undefined)?.effortLevel === 'xhigh',
      ),
    ).toBe(false)
  })

  it('propagates effort overrides on Claude Code custom Model API sessions and hidden answerQuestion alias models (#7481)', async () => {
    const sdkDir = path.join(tmpDir, 'sdk-provider-effort')
    await mkdir(sdkDir, { recursive: true })
    const entry = path.join(sdkDir, 'sdk.mjs')
    await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.314' }))

    const sdk = new FakeClaudeSdk()
    sdk.init = {
      ...sdk.init,
      models: [
        {
          value: 'default',
          resolvedModel: 'claude-opus-4-7',
          displayName: 'Default (recommended)',
          description: 'Opus 4.7',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'sonnet',
          resolvedModel: 'claude-sonnet-4-6',
          displayName: 'Sonnet 4.6',
          description: 'Sonnet 4.6',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'max'],
        },
      ],
    }
    sdk.sideAnswer = { response: 'Provider native answer.', synthetic: false }
    sdk.script = (query) => {
      query.running()
      query.emit({
        type: 'assistant',
        message: {
          id: `msg_${query.inputs.length}`,
          model: 'deepseek-v4.1-flash-1214',
          content: [{ type: 'text', text: 'Provider forked answer.' }],
        },
        parent_tool_use_id: null,
        uuid: `uuid-${query.inputs.length}`,
        session_id: query.sessionId,
      })
      query.finish()
    }

    const context: HostedContext = {
      def: CLAUDE_CODE,
      hooks: {
        traffic: () => {},
        account: () => {},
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
      claudeSettingsDir: path.join(tmpDir, 'claude-settings-provider'),
      spawn: () => new FakeChild() as never,
    }
    const connection = claudeSdkDriver(async () => sdk).connect(context)
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'claude-code' as AgentId, init, connection }

    const providerLaunchSpec = {
      env: {
        ANTHROPIC_BASE_URL: 'https://opencode.example/v1',
        ANTHROPIC_AUTH_TOKEN: 'tok',
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_CUSTOM_HEADERS: '',
        ANTHROPIC_MODEL: 'deepseek-v4.1-flash-1214',
      },
      claudeFlagEnv: {
        ANTHROPIC_BASE_URL: 'https://opencode.example/v1',
        ANTHROPIC_AUTH_TOKEN: 'tok',
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_CUSTOM_HEADERS: '',
        ANTHROPIC_MODEL: 'deepseek-v4.1-flash-1214',
      },
      effortLevels: ['low', 'medium', 'high', 'max'],
    }

    const agentProviders = {
      onChange: () => () => {},
      library: {},
      getConfig: () => ({ bindings: [{ providerId: 'opencode' }] }),
      isOfficialDisabled: () => false,
      inspectClaudeNativeEndpoint: () => null,
      hasUsableBoundProviderSync: () => true,
      prepareSessionLaunch: async () => ({
        launch: providerLaunchSpec,
        protocol: 'anthropic' as const,
        model: 'deepseek-v4.1-flash-1214',
      }),
    } as unknown as AgentProviderManager

    let latestSide: SideChatView | undefined
    const events = new Proxy({} as SessionEvents, {
      get: (_target, name) => {
        if (name === 'patches') {
          return (batch: PatchBatch) => {
            for (const patch of batch.patches) {
              if (patch.op === 'session.update' && patch.changes.sideChat !== undefined) {
                latestSide = patch.changes.sideChat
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
      agentProviders,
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
      now: () => 30_000,
    })
    managers.push(sessions)

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
      provider: { providerId: 'opencode', model: 'deepseek-v4.1-flash-1214' },
    })
    await sessions.watch(created.id, 'p1')

    const snap = await sessions.snapshot(created.id)
    const effortOpt = snap.session.config.find((o) => o.category === 'thought_level')
    expect(effortOpt?.value).toBe('high')

    // Matching the active provider session effort ('high') uses native askSideQuestion.
    await sessions.sideAsk(created.id, 'Same effort', null, null, 'queue', undefined, {
      effort: 'high',
    })
    await until(() => latestSide?.entries[0]?.status === 'answered')
    expect(sdk.queries).toHaveLength(1)
    expect(latestSide?.entries[0]?.route).toBe('claude')

    // Overriding side-chat effort to 'low' forks with providerLaunch and sends effortLevel: 'low'.
    await sessions.sideAsk(created.id, 'Lower effort', null, null, 'queue', undefined, {
      effort: 'low',
    })
    await until(() => latestSide?.entries[1]?.status === 'answered')
    expect(sdk.queries).toHaveLength(2)
    const providerFork = sdk.queries[1]!
    expect(providerFork.options.env?.ANTHROPIC_MODEL).toBe('deepseek-v4.1-flash-1214')
    expect(
      providerFork.calls.some(
        (c) =>
          c.method === 'applyFlagSettings' &&
          (c.args[0] as { effortLevel?: string } | undefined)?.effortLevel === 'low',
      ),
    ).toBe(true)

    // Hidden cross-agent answerQuestion resolves full modelId alias ('claude-sonnet-4-6' -> 'sonnet')
    // and applies the requested effortLevel, while answerQuestionWithUsage also reports the model.
    const answerWithUsage = await connection.answerQuestionWithUsage!(
      projectDir,
      [{ type: 'text', text: 'Quick check' }],
      () => {},
      new AbortController().signal,
      { model: 'claude-sonnet-4-6', effort: 'low' },
    )
    expect(answerWithUsage.text).toBe('Provider forked answer.')
    expect(answerWithUsage.model).toBe('claude-sonnet-4-6')
    const hiddenQuery = sdk.queries[2]!
    expect(hiddenQuery.calls.find((c) => c.method === 'setModel')?.args).toEqual(['sonnet'])
    expect(
      hiddenQuery.calls.some(
        (c) =>
          c.method === 'applyFlagSettings' &&
          (c.args[0] as { effortLevel?: string } | undefined)?.effortLevel === 'low',
      ),
    ).toBe(true)
  })
})
