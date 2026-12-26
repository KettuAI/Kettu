// Regression tests for #10979: switching an existing session (Bot main chat or regular user
// session) between agents re-selects the new agent's default next-message suggestion route,
// delivers the corresponding instruction on Turn 1, and leaves missing marker suggestions empty
// without falling back to `sampleNextMessage` (`route: "codex"`).

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type {
  AgentConnection,
  PromptBlock,
  PromptResult,
  SessionOptions,
  SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import { SUGGEST_MARKER_PROMPT, SUGGEST_PROMPT } from '../next-message'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'
import type { SessionEvents } from './deps'

const tempDirs: string[] = []
const managers: SessionManager[] = []
const savedAgyEnv = process.env.KETTU_AGY_SUGGEST
const savedCodexEnv = process.env.KETTU_CODEX_SUGGEST

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  if (savedAgyEnv === undefined) delete process.env.KETTU_AGY_SUGGEST
  else process.env.KETTU_AGY_SUGGEST = savedAgyEnv
  if (savedCodexEnv === undefined) delete process.env.KETTU_CODEX_SUGGEST
  else process.env.KETTU_CODEX_SUGGEST = savedCodexEnv

  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

interface OpenCall {
  agentId: AgentId
  method: 'new' | 'resume'
  acpSessionId: string
  options: SessionOptions
}

interface PromptCall {
  agentId: AgentId
  acpSessionId: string
  text: string
}

async function createSwitchSuggestHarness(options?: {
  kettuMcp?: boolean
  promptSuggestions?: boolean
  agySystemPromptAppend?: boolean
  codexResults?: Partial<PromptResult>[]
  agyResults?: Partial<PromptResult>[]
  preSeed?: SessionRecord[]
}) {
  const dir = await makeTempDir('kettu-switch-suggest-')
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  let acpSeq = 0
  let msgSeq = 0
  let codexTurn = 0
  let agyTurn = 0
  const targets = new Map<string, SessionTarget>()
  const openCalls: OpenCall[] = []
  const promptCalls: PromptCall[] = []
  const mcpCalls: { agentId: AgentId; kind: 'servers' | 'guide'; suggests: unknown }[] = []
  const sampleCalls: { sessionId: string; expectedTurnId: string | null | undefined }[] = []
  const hostSettings = {
    promptSuggestions: options?.promptSuggestions ?? true,
    startModes: {},
  }
  const kettuMcp = options?.kettuMcp ?? true
  const agySystemPromptAppend = options?.agySystemPromptAppend ?? true

  const makeConfig = (modelValue: string): ConfigOption[] => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: modelValue,
      choices: [{ value: modelValue, name: modelValue }],
    },
  ]

  const emitReply = (acpId: string, markdown: string) => {
    targets.get(acpId)?.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: `m:reply-${++msgSeq}`,
            markdown,
            attachments: [],
            streaming: false,
          },
        },
      ],
      effects: [],
    })
  }

  const makeRuntime = (agentId: 'codex' | 'antigravity') => {
    const model = agentId === 'codex' ? 'gpt-5.4' : 'gemini-4-neon'
    const connection: Partial<AgentConnection> = {
      isClosed: false,
      ownInstructions: agentId === 'codex',
      systemPromptAppend: agentId === 'antigravity' ? agySystemPromptAppend : false,
      allowsKettuTools: true,
      newSession: async (_cwd, opts = {}) => {
        const sessionId = `${agentId}-thr-${++acpSeq}`
        openCalls.push({ agentId, method: 'new', acpSessionId: sessionId, options: opts })
        return { sessionId, config: makeConfig(model) }
      },
      resumeSession: async (acpSessionId, _cwd, opts = {}) => {
        openCalls.push({ agentId, method: 'resume', acpSessionId, options: opts })
        return { sessionId: acpSessionId, config: makeConfig(model) }
      },
      setConfigOption: async () => makeConfig(model),
      prompt: async (acpId, blocks: readonly PromptBlock[]) => {
        const text = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n')
        promptCalls.push({ agentId, acpSessionId: acpId, text })
        emitReply(acpId, `Reply from ${agentId}`)
        if (agentId === 'codex') {
          const override = options?.codexResults?.[codexTurn++]
          return {
            stopReason: 'end_turn' as StopReason,
            tokens: null,
            models: [],
            turnId: `codex-turn-${codexTurn}`,
            ...override,
          }
        }
        const override = options?.agyResults?.[agyTurn++]
        return {
          stopReason: 'end_turn' as StopReason,
          tokens: null,
          models: [],
          turnId: `agy-turn-${agyTurn}`,
          ...override,
        }
      },
      ...(agentId === 'codex'
        ? {
            sampleNextMessage: async (sessionId, _question, _signal, expectedTurnId) => {
              sampleCalls.push({ sessionId, expectedTurnId })
              return { text: 'Sampled codex fallback', tokens: null, model }
            },
          }
        : {}),
      cancel: async () => {},
      register: (acpId, target) => {
        targets.set(acpId, target)
      },
      unregister: (acpId) => {
        targets.delete(acpId)
      },
      reopen: () => {},
      closeSession: async () => {},
    }
    return {
      agentId,
      kettu: kettuMcp,
      init: {
        version: '1.5.18',
        capabilities: {
          loadSession: false,
          resumeSession: true,
          forkSession: agentId === 'codex',
          listSessions: false,
          mcpHttp: kettuMcp,
          steering: false,
          images: false,
          promptSuggestions: false,
        },
      },
      connection,
    }
  }

  const runtimes = new Map<AgentId, ReturnType<typeof makeRuntime>>([
    ['codex', makeRuntime('codex')],
    ['antigravity', makeRuntime('antigravity')],
  ])

  const file = sessionsFile(dir, () => {})
  if (options?.preSeed) {
    file.save({ version: 1, sessions: options.preSeed })
    await file.flush()
  }

  const promptForMode = (suggests: unknown): string => {
    if (suggests === 'marker') return `<kettu-guide>\n${SUGGEST_MARKER_PROMPT}\n</kettu-guide>`
    if (suggests === 'tool') return `<kettu-guide>\n${SUGGEST_PROMPT}\n</kettu-guide>`
    return '<kettu-guide>basic</kettu-guide>'
  }

  const mcp = {
    servers: (_sid: string, rec: SessionRecord, _conn: unknown, suggests: unknown) => {
      mcpCalls.push({ agentId: rec.agentId, kind: 'servers', suggests })
      return [
        {
          type: 'http' as const,
          name: 'kettu',
          url: 'http://127.0.0.1:9999/mcp',
          headers: [],
          prompt: [promptForMode(suggests)],
        },
      ]
    },
    library: async () => [],
    detached: () => {},
    turnEnded: () => {},
    guide: (agentId: AgentId, suggests: unknown) => {
      mcpCalls.push({ agentId, kind: 'guide', suggests })
      return promptForMode(suggests)
    },
    builtinsOff: () => false,
  }

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => runtimes.has(id),
      name: (id: AgentId) => (id === 'codex' ? 'Codex' : 'Google Antigravity'),
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: (id: AgentId) => ({
        capabilities: runtimes.get(id)!.init.capabilities,
        limits: [],
        signIn: 'signed-in',
      }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: (id: AgentId) => runtimes.get(id),
      ensureReady: async (id: AgentId) => runtimes.get(id)!,
      authRequired: vi.fn(),
      signedIn: vi.fn(),
      offersFullAccess: () => true,
      hasContext: () => false,
      refreshLimits: async () => {},
    } as unknown as AgentManager,
    mcp: mcp as never,
    projects: {
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false, create: async () => dir } as unknown as ScratchFolders,
    file,
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => hostSettings as never,
  })
  managers.push(sessions)
  await sessions.load()

  const waitReady = async (id: string) => {
    await vi.waitFor(async () => {
      const snap = await sessions.snapshot(id)
      expect(snap.session.status).toBe('ready')
    })
  }

  return {
    sessions,
    file,
    repoDir,
    openCalls,
    promptCalls,
    mcpCalls,
    sampleCalls,
    hostSettings,
    waitReady,
  }
}

function mcpPromptText(opts: SessionOptions): string {
  return (opts.mcpServers ?? [])
    .flatMap((s) => (s.type === 'stdio' ? [] : (s.prompt ?? [])))
    .join('\n')
}

describe('next-message suggestion route after switching agents (#10979)', () => {
  it('re-selects Codex default marker route on Turn 1 when switching a personal bot_main chat back to an earlier Codex thread, without sampleNextMessage fallback', async () => {
    delete process.env.KETTU_CODEX_SUGGEST
    delete process.env.KETTU_AGY_SUGGEST

    const h = await createSwitchSuggestHarness({
      codexResults: [
        { markerSuggestion: { text: 'Initial codex tip', status: 'hit' } },
        { markerSuggestion: { text: 'Resumed codex marker tip', status: 'hit' } },
        { markerSuggestion: { text: null, status: 'miss' } },
      ],
      agyResults: [{ markerSuggestion: { text: 'Agy tip', status: 'hit' } }],
    })

    const { sessionId } = await h.sessions.createBotMainSession({
      bot: { id: 'bot-1', name: 'Helper', handle: 'helper', agentId: 'codex' } as never,
      workspaceDir: h.repoDir,
      workspaceScoped: false,
      title: 'Main chat',
    })
    await h.sessions.prompt(sessionId, [{ type: 'text', text: 'Turn 1 on Codex' }])
    await h.waitReady(sessionId)

    // Switch Bot main chat from Codex -> Antigravity.
    await h.sessions.switchAgent({
      sessionId,
      agentId: 'antigravity',
      content: [{ type: 'text', text: 'Turn 2 on Antigravity' }],
    })
    await h.waitReady(sessionId)

    // Switch Bot main chat back from Antigravity -> Codex (resuming the earlier Codex thread).
    h.openCalls.length = 0
    await h.sessions.switchAgent({
      sessionId,
      agentId: 'codex',
      content: [{ type: 'text', text: 'Turn 3 back on Codex' }],
    })
    await h.waitReady(sessionId)

    // Turn 1 after switching back must resume with marker instructions and publish the marker hit.
    expect(h.openCalls).toHaveLength(1)
    expect(h.openCalls[0]).toMatchObject({ agentId: 'codex', method: 'resume' })
    expect(mcpPromptText(h.openCalls[0]!.options)).toContain(SUGGEST_MARKER_PROMPT)
    expect((await h.sessions.snapshot(sessionId)).session.suggestion).toBe(
      'Resumed codex marker tip',
    )
    expect(h.sampleCalls).toHaveLength(0)

    await h.file.flush()
    expect((await h.file.load()).sessions.find((s) => s.id === sessionId)?.suggestRoute).toBe(
      'marker',
    )

    // Missing marker stays empty without issuing a sampleNextMessage fallback request.
    await h.sessions.prompt(sessionId, [{ type: 'text', text: 'Turn 4 with missing marker' }])
    await h.waitReady(sessionId)
    expect((await h.sessions.snapshot(sessionId)).session.suggestion).toBeNull()
    expect(h.sampleCalls).toHaveLength(0)
  })

  it('re-selects Codex default marker route on Turn 1 when switching a regular user session back to an earlier Codex thread, with or without Kettu MCP', async () => {
    delete process.env.KETTU_CODEX_SUGGEST
    delete process.env.KETTU_AGY_SUGGEST

    // With Kettu MCP enabled.
    const withMcp = await createSwitchSuggestHarness({
      codexResults: [
        { markerSuggestion: { text: 'First codex', status: 'hit' } },
        { markerSuggestion: { text: 'Back on codex', status: 'hit' } },
        { markerSuggestion: { text: null, status: 'miss' } },
      ],
      agyResults: [{ markerSuggestion: { text: 'On agy', status: 'hit' } }],
    })
    const created = await withMcp.sessions.create({
      agentId: 'codex',
      projectPath: withMcp.repoDir,
      prompt: [{ type: 'text', text: 'Start on Codex' }],
    })
    await withMcp.waitReady(created.id)
    await withMcp.sessions.switchAgent({
      sessionId: created.id,
      agentId: 'antigravity',
      content: [{ type: 'text', text: 'Move to Antigravity' }],
    })
    await withMcp.waitReady(created.id)

    withMcp.openCalls.length = 0
    await withMcp.sessions.switchAgent({
      sessionId: created.id,
      agentId: 'codex',
      content: [{ type: 'text', text: 'Return to Codex' }],
    })
    await withMcp.waitReady(created.id)

    expect(withMcp.openCalls[0]).toMatchObject({ agentId: 'codex', method: 'resume' })
    expect(mcpPromptText(withMcp.openCalls[0]!.options)).toContain(SUGGEST_MARKER_PROMPT)
    expect((await withMcp.sessions.snapshot(created.id)).session.suggestion).toBe('Back on codex')
    expect(withMcp.sampleCalls).toHaveLength(0)

    await withMcp.sessions.prompt(created.id, [{ type: 'text', text: 'Missing marker turn' }])
    await withMcp.waitReady(created.id)
    expect((await withMcp.sessions.snapshot(created.id)).session.suggestion).toBeNull()
    expect(withMcp.sampleCalls).toHaveLength(0)

    // With Kettu MCP disabled: standalone suggestMarkerPrompt must still be delivered on Turn 1.
    const noMcp = await createSwitchSuggestHarness({
      kettuMcp: false,
      codexResults: [
        { markerSuggestion: { text: 'No-MCP first', status: 'hit' } },
        { markerSuggestion: { text: 'No-MCP back', status: 'hit' } },
      ],
    })
    const noMcpSession = await noMcp.sessions.create({
      agentId: 'codex',
      projectPath: noMcp.repoDir,
      prompt: [{ type: 'text', text: 'Start without MCP' }],
    })
    await noMcp.waitReady(noMcpSession.id)
    await noMcp.sessions.switchAgent({
      sessionId: noMcpSession.id,
      agentId: 'antigravity',
      content: [{ type: 'text', text: 'Switch away' }],
    })
    await noMcp.waitReady(noMcpSession.id)

    noMcp.openCalls.length = 0
    await noMcp.sessions.switchAgent({
      sessionId: noMcpSession.id,
      agentId: 'codex',
      content: [{ type: 'text', text: 'Switch back without MCP' }],
    })
    await noMcp.waitReady(noMcpSession.id)

    expect(noMcp.openCalls[0]).toMatchObject({ agentId: 'codex', method: 'resume' })
    expect(noMcp.openCalls[0]!.options.suggestMarkerPrompt).toBe(SUGGEST_MARKER_PROMPT)
    expect((await noMcp.sessions.snapshot(noMcpSession.id)).session.suggestion).toBe('No-MCP back')
    expect(noMcp.sampleCalls).toHaveLength(0)
  })

  it('uses Codex marker route on Turn 1 when switching fresh from Antigravity to Codex in both bot_main and user sessions', async () => {
    delete process.env.KETTU_CODEX_SUGGEST
    delete process.env.KETTU_AGY_SUGGEST

    for (const kind of ['bot_main', 'user'] as const) {
      const h = await createSwitchSuggestHarness({
        agyResults: [{ markerSuggestion: { text: 'Agy suggestion', status: 'hit' } }],
        codexResults: [
          { markerSuggestion: { text: 'Fresh codex marker', status: 'hit' } },
          { markerSuggestion: { text: null, status: 'miss' } },
        ],
      })
      const sessionId =
        kind === 'bot_main'
          ? (
              await h.sessions.createBotMainSession({
                bot: {
                  id: 'bot-fresh',
                  name: 'Bot',
                  handle: 'bot',
                  agentId: 'antigravity',
                } as never,
                workspaceDir: h.repoDir,
                workspaceScoped: false,
                title: 'Main chat',
              })
            ).sessionId
          : (
              await h.sessions.create({
                agentId: 'antigravity',
                projectPath: h.repoDir,
                prompt: [{ type: 'text', text: 'Start on Agy' }],
              })
            ).id
      if (kind === 'bot_main') {
        await h.sessions.prompt(sessionId, [{ type: 'text', text: 'Start on Agy' }])
      }
      await h.waitReady(sessionId)

      h.openCalls.length = 0
      await h.sessions.switchAgent({
        sessionId,
        agentId: 'codex',
        content: [{ type: 'text', text: 'Switch to Codex' }],
      })
      await h.waitReady(sessionId)

      expect(h.openCalls[0]).toMatchObject({ agentId: 'codex', method: 'new' })
      expect(mcpPromptText(h.openCalls[0]!.options)).toContain(SUGGEST_MARKER_PROMPT)
      expect((await h.sessions.snapshot(sessionId)).session.suggestion).toBe('Fresh codex marker')
      expect(h.sampleCalls).toHaveLength(0)

      await h.file.flush()
      expect((await h.file.load()).sessions.find((s) => s.id === sessionId)?.suggestRoute).toBe(
        'marker',
      )

      await h.sessions.prompt(sessionId, [{ type: 'text', text: 'Turn with missing marker' }])
      await h.waitReady(sessionId)
      expect((await h.sessions.snapshot(sessionId)).session.suggestion).toBeNull()
      expect(h.sampleCalls).toHaveLength(0)
    }
  })

  it('re-selects Antigravity default marker route and sends Turn 1 instructions when switching back across earlier threads', async () => {
    delete process.env.KETTU_CODEX_SUGGEST
    delete process.env.KETTU_AGY_SUGGEST

    const h = await createSwitchSuggestHarness({
      agySystemPromptAppend: true,
      agyResults: [
        { markerSuggestion: { text: 'Agy 1', status: 'hit' } },
        { markerSuggestion: { text: 'Agy 2', status: 'hit' } },
        { markerSuggestion: { text: 'Agy 3', status: 'hit' } },
      ],
      codexResults: [
        { markerSuggestion: { text: 'Codex 1', status: 'hit' } },
        { markerSuggestion: { text: 'Codex 2', status: 'hit' } },
      ],
    })
    const { sessionId } = await h.sessions.createBotMainSession({
      bot: { id: 'bot-rt', name: 'RT', handle: 'rt', agentId: 'antigravity' } as never,
      workspaceDir: h.repoDir,
      workspaceScoped: false,
      title: 'Main chat',
    })
    await h.sessions.prompt(sessionId, [{ type: 'text', text: 'Agy turn 1' }])
    await h.waitReady(sessionId)
    await h.sessions.switchAgent({
      sessionId,
      agentId: 'codex',
      content: [{ type: 'text', text: 'Codex turn 1' }],
    })
    await h.waitReady(sessionId)
    await h.sessions.switchAgent({
      sessionId,
      agentId: 'antigravity',
      content: [{ type: 'text', text: 'Agy turn 2' }],
    })
    await h.waitReady(sessionId)
    // Now both Agy and Codex are in earlier[]; switching Agy -> Codex (back) -> Agy (back) must
    // still select marker (never fall back to legacy tool) and deliver the instruction on Turn 1.
    await h.sessions.switchAgent({
      sessionId,
      agentId: 'codex',
      content: [{ type: 'text', text: 'Codex turn 2' }],
    })
    await h.waitReady(sessionId)

    h.promptCalls.length = 0
    h.openCalls.length = 0
    await h.sessions.switchAgent({
      sessionId,
      agentId: 'antigravity',
      content: [{ type: 'text', text: 'Agy turn 3' }],
    })
    await h.waitReady(sessionId)

    expect(h.openCalls[0]).toMatchObject({ agentId: 'antigravity', method: 'resume' })
    expect(h.promptCalls[0]?.text).toContain(SUGGEST_MARKER_PROMPT)
    expect((await h.sessions.snapshot(sessionId)).session.suggestion).toBe('Agy 3')
    await h.file.flush()
    expect((await h.file.load()).sessions.find((s) => s.id === sessionId)?.suggestRoute).toBe(
      'marker',
    )
  })

  it('pins off and avoids legacy fork sampling when switching back to Codex on ineligible or disabled sessions', async () => {
    delete process.env.KETTU_CODEX_SUGGEST
    delete process.env.KETTU_AGY_SUGGEST

    const h = await createSwitchSuggestHarness({
      promptSuggestions: false,
      codexResults: [
        { markerSuggestion: { text: 'Ignored 1', status: 'hit' } },
        { markerSuggestion: { text: 'Ignored 2', status: 'hit' } },
      ],
    })
    const created = await h.sessions.create({
      agentId: 'codex',
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'Turn 1' }],
    })
    await h.waitReady(created.id)
    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: 'antigravity',
      content: [{ type: 'text', text: 'Turn 2' }],
    })
    await h.waitReady(created.id)

    h.openCalls.length = 0
    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: 'codex',
      content: [{ type: 'text', text: 'Turn 3' }],
    })
    await h.waitReady(created.id)

    expect(h.openCalls[0]).toMatchObject({ agentId: 'codex', method: 'resume' })
    expect(mcpPromptText(h.openCalls[0]!.options)).not.toContain(SUGGEST_MARKER_PROMPT)
    expect((await h.sessions.snapshot(created.id)).session.suggestion).toBeNull()
    expect(h.sampleCalls).toHaveLength(0)
    await h.file.flush()
    expect((await h.file.load()).sessions.find((s) => s.id === created.id)?.suggestRoute).toBe(
      'off',
    )

    // Channel Bot chat (outside: true) is ineligible for suggestions and also pins 'off'.
    const ch = await createSwitchSuggestHarness({
      promptSuggestions: true,
      codexResults: [{ markerSuggestion: { text: 'Never shown', status: 'hit' } }],
    })
    const { sessionId: channelId } = await ch.sessions.createBotMainSession({
      bot: { id: 'bot-ch', name: 'Ch', handle: 'ch', agentId: 'codex' } as never,
      workspaceDir: ch.repoDir,
      workspaceScoped: false,
      title: 'Channel chat',
      outside: true,
    })
    await ch.sessions.prompt(channelId, [{ type: 'text', text: 'Channel 1' }])
    await ch.waitReady(channelId)
    await ch.sessions.switchAgent({
      sessionId: channelId,
      agentId: 'antigravity',
      content: [{ type: 'text', text: 'Channel 2' }],
    })
    await ch.waitReady(channelId)
    ch.openCalls.length = 0
    await ch.sessions.switchAgent({
      sessionId: channelId,
      agentId: 'codex',
      content: [{ type: 'text', text: 'Channel 3' }],
    })
    await ch.waitReady(channelId)
    expect(ch.openCalls[0]).toMatchObject({ agentId: 'codex', method: 'resume' })
    expect(mcpPromptText(ch.openCalls[0]!.options)).not.toContain(SUGGEST_MARKER_PROMPT)
    expect(ch.sampleCalls).toHaveLength(0)
    await ch.file.flush()
    expect((await ch.file.load()).sessions.find((s) => s.id === channelId)?.suggestRoute).toBe(
      'off',
    )
  })

  it('upgrades a legacy pre-#7560 Codex session to marker when switching away and back, and respects env overrides', async () => {
    delete process.env.KETTU_CODEX_SUGGEST
    delete process.env.KETTU_AGY_SUGGEST

    const legacyRepo = await makeTempDir('kettu-legacy-bot-codex-')
    const legacy = await createSwitchSuggestHarness({
      codexResults: [{ markerSuggestion: { text: 'Upgraded marker', status: 'hit' } }],
      agyResults: [{ markerSuggestion: { text: 'Agy middle', status: 'hit' } }],
      preSeed: [
        {
          id: 'legacy-bot-codex',
          agentId: 'codex',
          acpSessionId: 'codex-legacy-99',
          projectPath: legacyRepo,
          title: 'Main chat',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: null,
          parentId: null,
          origin: 'bot_main',
          bot: { botId: 'bot-legacy', role: 'main' },
          description: null,
          branch: null,
        },
      ],
    })

    await legacy.sessions.switchAgent({
      sessionId: 'legacy-bot-codex',
      agentId: 'antigravity',
      content: [{ type: 'text', text: 'Move to Agy' }],
    })
    await legacy.waitReady('legacy-bot-codex')

    legacy.openCalls.length = 0
    await legacy.sessions.switchAgent({
      sessionId: 'legacy-bot-codex',
      agentId: 'codex',
      content: [{ type: 'text', text: 'Back to Codex' }],
    })
    await legacy.waitReady('legacy-bot-codex')

    expect(legacy.openCalls[0]).toMatchObject({
      agentId: 'codex',
      method: 'resume',
      acpSessionId: 'codex-legacy-99',
    })
    expect(mcpPromptText(legacy.openCalls[0]!.options)).toContain(SUGGEST_MARKER_PROMPT)
    expect((await legacy.sessions.snapshot('legacy-bot-codex')).session.suggestion).toBe(
      'Upgraded marker',
    )
    expect(legacy.sampleCalls).toHaveLength(0)

    // Respect KETTU_CODEX_SUGGEST=fork override when explicitly configured.
    process.env.KETTU_CODEX_SUGGEST = 'fork'
    const envRun = await createSwitchSuggestHarness({
      codexResults: [{ markerSuggestion: { text: null, status: 'miss' } }],
    })
    const created = await envRun.sessions.create({
      agentId: 'codex',
      projectPath: envRun.repoDir,
      prompt: [{ type: 'text', text: 'Turn 1' }],
    })
    await envRun.waitReady(created.id)
    await envRun.sessions.switchAgent({
      sessionId: created.id,
      agentId: 'antigravity',
      content: [{ type: 'text', text: 'Turn 2' }],
    })
    await envRun.waitReady(created.id)
    envRun.sampleCalls.length = 0
    envRun.openCalls.length = 0
    await envRun.sessions.switchAgent({
      sessionId: created.id,
      agentId: 'codex',
      content: [{ type: 'text', text: 'Turn 3' }],
    })
    await envRun.waitReady(created.id)
    expect(envRun.openCalls[0]).toMatchObject({ agentId: 'codex', method: 'resume' })
    expect(mcpPromptText(envRun.openCalls[0]!.options)).not.toContain(SUGGEST_MARKER_PROMPT)
    await vi.waitFor(() => expect(envRun.sampleCalls).toHaveLength(1))
  })
})
