// End-to-end tests wiring real SessionManager, BotManager, and PromptPrefixStore to verify that
// newly created sibling Bot chats (`open_bot_chat` with start_turn=false/true, manual `+` chats,
// and pre-warmed blank chats) freeze accurate sibling-chat framing and handoff briefs on turn 1,
// and that pre-turn-1 metadata mutations invalidate stale frozen prefixes (#7977).

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentStatus, SessionSummary } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { PromptBlock, SessionOptions, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile, type PromptPrefixPayload } from '../storage'
import { BotManager } from './manager'

function makeSettings(): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: {},
    addedAgents: [],
    disabledAgents: [],
    proxy: { mode: 'environment' },
    git: { ...DEFAULT_SETTINGS.git },
    mcp: { kettu: { off: [] } },
    marketplace: { mcp: [], skills: [] },
    startModes: {},
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    bots: { maxConcurrent: 6, allowAgentHandoff: true },
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: 'claude-code',
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

function fakeAgent(id: AgentStatus['id'], name: string): AgentStatus {
  return {
    id,
    name,
    harnessId: id as AgentStatus['harnessId'],
    harnessName: name,
    isDefault: true,
    hidden: false,
    disabled: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: id,
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: true },
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      forkSession: false,
      forkAtMessage: false,
      steering: true,
      reports: false,
      context: false,
      liveContext: false,
      account: false,
      mcpHttp: true,
      prompt: null,
    },
  }
}

function makeConfig(): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'plan', name: 'Plan' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    },
  ]
}

interface StoredSessionIndexEntry {
  id: string
  acpSessionId: string
  promptPrefixRef?: { acpSessionId: string; hash: string }
}

describe('Bot sibling chat initial <kettu-bot-context> and frozen prompt prefix (#7977)', () => {
  let tmpDir: string
  let projectDir: string
  const sessionManagers: SessionManager[] = []
  const botManagers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-sibling-ctx-'))
    projectDir = path.join(tmpDir, 'project-app')
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const botManager of botManagers.splice(0)) {
      await botManager.dispose()
    }
    for (const sessions of sessionManagers.splice(0)) {
      sessions.shutdown()
      await sessions.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  async function setupStack() {
    let acpSeq = 1
    const targets = new Map<string, SessionTarget>()
    const configs = new Map<string, ConfigOption[]>()
    const newSessionsByAcp = new Map<string, { cwd: string; options: SessionOptions | undefined }>()
    const newSessionCalls: Array<{
      acpSessionId: string
      cwd: string
      options: SessionOptions | undefined
    }> = []
    const loadSessionCalls: Array<{
      acpSessionId: string
      cwd: string
      options: SessionOptions | undefined
    }> = []
    const promptCalls: Array<{ acpSessionId: string; blocks: readonly PromptBlock[] }> = []
    const botManagerRef: { current: BotManager | null } = { current: null }

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      systemPromptAppend: true,
      register: (acpId: string, target: SessionTarget) => {
        targets.set(acpId, target)
      },
      unregister: (acpId: string) => {
        targets.delete(acpId)
      },
      newSession: async (cwd: string, options?: SessionOptions) => {
        const sessionId = `acp-${acpSeq++}`
        const config = makeConfig()
        configs.set(sessionId, config)
        newSessionsByAcp.set(sessionId, { cwd, options })
        newSessionCalls.push({ acpSessionId: sessionId, cwd, options })
        return { sessionId, config: structuredClone(config), commands: [] }
      },
      loadSession: async (sessionId: string, cwd: string, options?: SessionOptions) => {
        loadSessionCalls.push({ acpSessionId: sessionId, cwd, options })
        return {
          config: structuredClone(configs.get(sessionId) ?? makeConfig()),
          commands: [],
        }
      },
      setConfigOption: async (acpSessionId: string, optionId: string, value: string | boolean) => {
        const next = (configs.get(acpSessionId) ?? makeConfig()).map((opt) =>
          opt.id === optionId ? ({ ...opt, value } as ConfigOption) : opt,
        )
        configs.set(acpSessionId, next)
        return structuredClone(next)
      },
      prompt: async (acpSessionId: string, blocks: readonly PromptBlock[]) => {
        promptCalls.push({ acpSessionId, blocks })
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
      closeSession: async () => {},
    }

    const runtime = {
      agentId: 'claude-code' as const,
      harnessVersion: '1.0.0',
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          forkSession: false,
          mcpHttp: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }

    const events = new Proxy(
      {
        summary: (summary: SessionSummary, portIds?: readonly string[]) => {
          if (portIds) return
          void botManagerRef.current?.onLocalSessionUpdate({
            sessionId: summary.id,
            status: summary.status,
            permissionCount: summary.permissionCount,
            error: summary.lastTurn?.error ?? null,
            branch: summary.branch,
            archivedAt: summary.archivedAt,
            origin: summary.origin,
            workPending: summary.workPending === true,
            lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
            lastTurnReason: summary.lastTurn?.reason ?? null,
            interrupted: summary.interrupted ?? null,
          })
        },
        removed: (sessionId: string, portIds?: readonly string[]) => {
          if (portIds) return
          void botManagerRef.current?.onMainSessionRemoved(sessionId)
          void botManagerRef.current?.onLocalSessionRemoved(sessionId)
        },
      } as unknown as SessionEvents,
      {
        get(target, prop) {
          if (prop in target) return (target as unknown as Record<PropertyKey, unknown>)[prop]
          return () => {}
        },
      },
    )

    const indexFile = sessionsFile(tmpDir, () => {})
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Claude Code',
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [{ path: projectDir, name: 'project-app', missing: false, lastOpenedAt: 1 }],
        find: (folder: string) =>
          folder === projectDir
            ? { path: projectDir, name: 'project-app', missing: false, lastOpenedAt: 1 }
            : undefined,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: indexFile,
      returned: returnedFile(tmpDir, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events,
      settings: () => ({ startModes: {} }) as never,
      botMainContext: (botId, sessionId, options) =>
        botManagerRef.current?.mainContextPreamble(botId, sessionId, options) ??
        Promise.resolve(null),
      restoreBotChat: (sessionId) =>
        botManagerRef.current?.restoreChatBySession(sessionId) ?? Promise.resolve(false),
      onBotChatArchived: (sessionId) =>
        botManagerRef.current?.syncChatArchivedFromSession(sessionId) ?? Promise.resolve(false),
      showingPorts: (sessionId) =>
        botManagerRef.current?.showingPortsForMainSession(sessionId) ?? [],
    })
    sessionManagers.push(sessions)
    await sessions.load()

    const makeBotManager = () => {
      const botManager = new BotManager({
        userDataPath: tmpDir,
        platform: 'darwin',
        homeDir: tmpDir,
        hostName: () => 'Test Mac',
        settings: makeSettings,
        projects: () => [
          { path: projectDir, name: 'project-app', missing: false, lastOpenedAt: 1 },
        ],
        agents: () => [fakeAgent('claude-code', 'Claude Code')],
        sessions: {
          createMainSession: (params) => sessions.createBotMainSession(params),
          prepareMainSession: (params, portId) => sessions.prepareBotMainSession(params, portId),
          discardPreparedBotSession: (botId, portId, preparedId) =>
            sessions.discardPreparedBotSession(botId, portId, preparedId),
          dropPreparedForBot: (botId) => sessions.dropPreparedForBot(botId),
          holdOpening: (sid) => sessions.holdBotMainOpening(sid),
          releaseOpeningHold: (sid) => sessions.releaseBotMainOpening(sid),
          botMainSessions: (botId) => sessions.botMainSessions(botId),
          chatSessionState: (sid, botId) => sessions.botChatState(sid, botId),
          restoreBotChat: (sid) => sessions.restoreBotChat(sid),
          setBotChatLevel: (sid, level) => sessions.setBotChatLevel(sid, level),
          sessionTitle: (sid) => (sessions.has(sid) ? sessions.summary(sid).title : null),
          renameSession: (sid, title) => sessions.rename(sid, title),
          isBotMainNonEmpty: (sid) => sessions.isBotMainNonEmpty(sid),
          hasActiveMainSession: (sid, botId) => sessions.botChatState(sid, botId) === 'active',
          createWorkSession: (params) => sessions.createBotWorkSession(params),
          sendMessage: async (sid, content, options) => {
            const { portId, device, ...queueOptions } = options ?? {}
            await sessions.queue(
              sid,
              content,
              portId,
              device,
              undefined,
              Object.keys(queueOptions).length > 0 ? queueOptions : undefined,
            )
          },
          markBotContextDirty: (sid) => sessions.markBotContextDirty(sid),
          addNotice: (sid, notice) => sessions.addBotNotice(sid, notice),
          readLatestReply: (sid) => sessions.lastReply(sid),
          archiveSession: (sid) => sessions.archive(sid, true),
          deleteSession: (sid) => sessions.delete(sid),
          botRefOf: (sid) => sessions.botRefOf(sid),
          countBotWorkSessions: () => 0,
          isSessionRunning: (sid) =>
            sessions.has(sid) && sessions.summary(sid).status === 'running',
          shownChanged: (sid) => sessions.syncShown(sid),
          upsertReceiptJob: () => {},
          addHandoffEntry: () => null,
          updateHandoffEntry: () => {},
        },
        emit: () => {},
        log: () => {},
      })
      botManagers.push(botManager)
      botManagerRef.current = botManager
      return botManager
    }

    const botManager = makeBotManager()

    const readIndexEntry = async (sessionId: string): Promise<StoredSessionIndexEntry | null> => {
      await sessions.flush()
      const raw = JSON.parse(await readFile(indexFile.file, 'utf8')) as {
        sessions?: StoredSessionIndexEntry[]
      }
      return raw.sessions?.find((entry) => entry.id === sessionId) ?? null
    }

    const readFrozenPrefix = async (sessionId: string): Promise<PromptPrefixPayload | null> => {
      const entry = await readIndexEntry(sessionId)
      const hash = entry?.promptPrefixRef?.hash
      if (!hash) return null
      const prefixPath = path.join(path.dirname(indexFile.file), 'prompt-prefixes', `${hash}.json`)
      return JSON.parse(await readFile(prefixPath, 'utf8')) as PromptPrefixPayload
    }

    const acpIdOf = async (sessionId: string): Promise<string> => {
      const entry = await readIndexEntry(sessionId)
      if (!entry?.acpSessionId) throw new Error(`Missing acpSessionId for ${sessionId}`)
      return entry.acpSessionId
    }

    return {
      sessions,
      botManager,
      makeBotManager,
      newSessionCalls,
      newSessionsByAcp,
      loadSessionCalls,
      promptCalls,
      readIndexEntry,
      readFrozenPrefix,
      acpIdOf,
    }
  }

  it('freezes sibling framing and handoff brief on turn 1 for open_bot_chat(start_turn=false) without leaking to main chat', async () => {
    const stack = await setupStack()
    const bot = await stack.botManager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      roleMarkdown: '# Ops Bot\nKeep production deploys healthy.',
    })

    const { sessionId: mainSessionId } = await stack.botManager.sendMain({
      botId: bot.id,
      text: 'Main release planning',
    })
    const mainAcpId = await stack.acpIdOf(mainSessionId)
    const mainFrozen = await stack.readFrozenPrefix(mainSessionId)
    expect(mainFrozen?.botContext).toContain('This is your main chat.')
    expect(mainFrozen?.botContext).not.toContain('This is one of your chats beside the main one')
    expect(mainFrozen?.botContext).not.toContain('## Handoff brief from sibling chat')
    expect(mainFrozen?.systemPromptAppend).toContain('This is your main chat.')

    const opened = await stack.botManager.openSiblingChat({
      callerSessionId: mainSessionId,
      title: 'Topic B',
      brief: 'Context summary for Topic B canary checks.',
      startTurn: false,
    })

    expect(opened.started).toBe(false)
    const siblingAcpId = await stack.acpIdOf(opened.sessionId)
    const siblingAttach = stack.newSessionsByAcp.get(siblingAcpId)?.options
    expect(siblingAttach?.botContext).toContain(
      'This is one of your chats beside the main one ("Topic B"):',
    )
    expect(siblingAttach?.botContext).not.toContain('This is your main chat.')
    expect(siblingAttach?.botContext).toContain(
      '## Handoff brief from sibling chat ("Main release planning")',
    )
    expect(siblingAttach?.botContext).toContain('Context summary for Topic B canary checks.')
    expect(siblingAttach?.systemPromptAppend).toContain(
      'This is one of your chats beside the main one ("Topic B"):',
    )
    expect(siblingAttach?.systemPromptAppend).not.toContain('This is your main chat.')
    expect(siblingAttach?.systemPromptAppend).toContain('## Handoff brief from sibling chat')
    expect(siblingAttach?.systemPromptAppend).toContain(
      'Context summary for Topic B canary checks.',
    )

    // Persisted prompt-prefixes/<hash>.json matches the exact sibling context on pass 1.
    const siblingFrozen = await stack.readFrozenPrefix(opened.sessionId)
    expect(siblingFrozen?.botContext).toContain(
      'This is one of your chats beside the main one ("Topic B"):',
    )
    expect(siblingFrozen?.botContext).not.toContain('This is your main chat.')
    expect(siblingFrozen?.botContext).toContain('## Handoff brief from sibling chat')
    expect(siblingFrozen?.botContext).toContain('Context summary for Topic B canary checks.')
    expect(siblingFrozen?.systemPromptAppend).toContain(
      'This is one of your chats beside the main one ("Topic B"):',
    )
    expect(siblingFrozen?.systemPromptAppend).toContain(
      'Context summary for Topic B canary checks.',
    )

    // Turn 1 in sibling chat sends clean user prompt (systemPromptAppend already holds exact context).
    const promptsBefore = stack.promptCalls.length
    await stack.botManager.sendChat({
      botId: bot.id,
      chatId: opened.chatId,
      text: 'What brief did you receive?',
    })
    const turn1 = stack.promptCalls
      .slice(promptsBefore)
      .find((call) => call.acpSessionId === siblingAcpId)
    expect(turn1?.blocks).toEqual([{ type: 'text', text: 'What brief did you receive?' }])

    // Main chat stays framed as main chat and never receives the sibling's brief.
    const mainPreamble = await stack.botManager.mainContextPreamble(bot.id, mainSessionId)
    expect(mainPreamble).toContain('This is your main chat.')
    expect(mainPreamble).not.toContain('## Handoff brief from sibling chat')
    expect(mainPreamble).not.toContain('Context summary for Topic B canary checks.')
    expect(stack.newSessionsByAcp.get(mainAcpId)?.options?.systemPromptAppend).toContain(
      'This is your main chat.',
    )

    // Sibling brief persists across BotManager reload and is cleaned up when the chat is deleted.
    await stack.botManager.dispose()
    const reloaded = stack.makeBotManager()
    const reloadedSibling = await reloaded.mainContextPreamble(bot.id, opened.sessionId)
    expect(reloadedSibling).toContain('This is one of your chats beside the main one ("Topic B"):')
    expect(reloadedSibling).toContain('## Handoff brief from sibling chat')
    expect(reloadedSibling).toContain('Context summary for Topic B canary checks.')

    await reloaded.deleteChat(bot.id, opened.chatId)
    const afterDelete = await reloaded.mainContextPreamble(bot.id, opened.sessionId)
    expect(afterDelete).not.toContain('Context summary for Topic B canary checks.')
  })

  it('freezes sibling framing and handoff brief on turn 1 for open_bot_chat(start_turn=true)', async () => {
    const stack = await setupStack()
    const bot = await stack.botManager.create({
      name: 'Triage Bot',
      handle: 'triage',
      agentId: 'claude-code',
      roleMarkdown: '# Triage Bot\nInvestigate regressions quickly.',
    })

    const { sessionId: mainSessionId } = await stack.botManager.sendMain({
      botId: bot.id,
      text: 'Main triage thread',
    })

    const opened = await stack.botManager.openSiblingChat({
      callerSessionId: mainSessionId,
      title: 'Topic C',
      brief: 'Start immediately on flaky CI logs.',
      startTurn: true,
    })

    expect(opened.started).toBe(true)
    const siblingAcpId = await stack.acpIdOf(opened.sessionId)
    const siblingAttach = stack.newSessionsByAcp.get(siblingAcpId)?.options
    expect(siblingAttach?.botContext).toContain(
      'This is one of your chats beside the main one ("Topic C"):',
    )
    expect(siblingAttach?.botContext).not.toContain('This is your main chat.')
    expect(siblingAttach?.botContext).toContain(
      '## Handoff brief from sibling chat ("Main triage thread")',
    )
    expect(siblingAttach?.botContext).toContain('Start immediately on flaky CI logs.')
    expect(siblingAttach?.systemPromptAppend).toContain(
      'This is one of your chats beside the main one ("Topic C"):',
    )
    expect(siblingAttach?.systemPromptAppend).not.toContain('This is your main chat.')
    expect(siblingAttach?.systemPromptAppend).toContain('## Handoff brief from sibling chat')
    expect(siblingAttach?.systemPromptAppend).toContain('Start immediately on flaky CI logs.')

    const siblingFrozen = await stack.readFrozenPrefix(opened.sessionId)
    expect(siblingFrozen?.botContext).toContain(
      'This is one of your chats beside the main one ("Topic C"):',
    )
    expect(siblingFrozen?.botContext).not.toContain('This is your main chat.')
    expect(siblingFrozen?.botContext).toContain('Start immediately on flaky CI logs.')

    // Opening prompt was dispatched immediately on turn 1.
    const openingTurn = stack.promptCalls.find((call) => call.acpSessionId === siblingAcpId)
    expect(openingTurn).toBeDefined()
    expect(
      openingTurn?.blocks.some(
        (block) =>
          block.type === 'text' && block.text.includes('Start immediately on flaky CI logs.'),
      ),
    ).toBe(true)

    // Main chat stays unaffected and does not receive the sibling brief.
    const mainPreamble = await stack.botManager.mainContextPreamble(bot.id, mainSessionId)
    expect(mainPreamble).toContain('This is your main chat.')
    expect(mainPreamble).not.toContain('Start immediately on flaky CI logs.')
  })

  it('frames manual + sibling chats as sibling chats on both cold create and pre-warmed prepareChat', async () => {
    const stack = await setupStack()
    const bot = await stack.botManager.create({
      name: 'Warm Bot',
      handle: 'warm',
      agentId: 'claude-code',
      roleMarkdown: '# Warm Bot',
    })

    // 1. Pre-warm blank main chat on port-1 -> freezes main-chat framing.
    const mainPrep = await stack.botManager.prepareChat({ botId: bot.id }, 'port-1')
    expect(mainPrep.preparedId).toBeTruthy()
    expect(stack.newSessionCalls).toHaveLength(1)
    expect(stack.newSessionCalls[0]!.options?.systemPromptAppend).toContain(
      'This is your main chat.',
    )

    // 2. Open blank `+ New chat` sibling and pre-warm on the same port -> must NOT reuse main prepared session!
    const { chatId: siblingChatId } = await stack.botManager.newChat(bot.id)
    const siblingPrep = await stack.botManager.prepareChat(
      { botId: bot.id, chatId: siblingChatId },
      'port-1',
    )
    expect(siblingPrep.preparedId).toBeTruthy()
    expect(siblingPrep.preparedId).not.toBe(mainPrep.preparedId)
    expect(stack.newSessionCalls).toHaveLength(2)
    expect(stack.newSessionCalls[1]!.options?.systemPromptAppend).toContain(
      'This is one of your chats beside the main one:',
    )
    expect(stack.newSessionCalls[1]!.options?.systemPromptAppend).not.toContain(
      'This is your main chat.',
    )
    expect(stack.newSessionCalls[1]!.options?.systemPromptAppend).not.toContain(
      '## Handoff brief from sibling chat',
    )

    // 3. Sending on the sibling chat adopts the sibling prepared session with sibling framing intact.
    const siblingSent = await stack.botManager.sendChat(
      {
        botId: bot.id,
        chatId: siblingChatId,
        text: 'Hello from pre-warmed sibling',
        preparedId: siblingPrep.preparedId!,
      },
      { portId: 'port-1' },
    )
    expect(siblingSent.sessionId).toBe(siblingPrep.preparedId)
    expect(stack.newSessionCalls).toHaveLength(2)
    const siblingFrozen = await stack.readFrozenPrefix(siblingSent.sessionId)
    expect(siblingFrozen?.botContext).toContain('This is one of your chats beside the main one:')
    expect(siblingFrozen?.botContext).not.toContain('This is your main chat.')

    // 4. Cold-started `+ New chat` renamed before first message freezes sibling framing with its title.
    const { chatId: manualChatId } = await stack.botManager.newChat(bot.id)
    await stack.botManager.renameChat(bot.id, manualChatId, 'Design review')
    const manualSent = await stack.botManager.sendChat({
      botId: bot.id,
      chatId: manualChatId,
      text: 'Review the API schema',
    })
    const manualFrozen = await stack.readFrozenPrefix(manualSent.sessionId)
    expect(manualFrozen?.botContext).toContain(
      'This is one of your chats beside the main one ("Design review"):',
    )
    expect(manualFrozen?.botContext).not.toContain('This is your main chat.')
    expect(manualFrozen?.botContext).not.toContain('## Handoff brief from sibling chat')

    // 5. Main chat still opens with main-chat framing.
    const { sessionId: mainSessionId } = await stack.botManager.sendMain({
      botId: bot.id,
      text: 'Hello main chat',
    })
    const mainFrozen = await stack.readFrozenPrefix(mainSessionId)
    expect(mainFrozen?.botContext).toContain('This is your main chat.')
    expect(mainFrozen?.botContext).not.toContain('This is one of your chats beside the main one')
  })

  it('clears pre-turn-1 frozen prefix on post-creation metadata mutations while preserving post-turn-1 cache prefix', async () => {
    const stack = await setupStack()
    const bot = await stack.botManager.create({
      name: 'Mutable Bot',
      handle: 'mutable',
      agentId: 'claude-code',
      roleMarkdown: '# Initial role',
    })
    const { sessionId: mainSessionId } = await stack.botManager.sendMain({
      botId: bot.id,
      text: 'Main thread',
    })

    const opened = await stack.botManager.openSiblingChat({
      callerSessionId: mainSessionId,
      title: 'Initial Topic',
      brief: 'Carry over this context.',
      startTurn: false,
    })
    const siblingAcpId = await stack.acpIdOf(opened.sessionId)
    expect((await stack.readIndexEntry(opened.sessionId))?.promptPrefixRef).toBeDefined()

    // Before turn 1, updating role / renaming sibling chat marks dirty AND drops stale pre-turn-1 frozen prefix.
    await stack.botManager.update(bot.id, { roleMarkdown: '# Updated role before turn 1' })
    await stack.botManager.renameChat(bot.id, opened.chatId, 'Renamed Topic')
    expect((await stack.readIndexEntry(opened.sessionId))?.promptPrefixRef).toBeUndefined()

    // Turn 1 while live injects the updated <kettu-bot-context> wire-only (with new title, role, and brief).
    const promptsBeforeTurn1 = stack.promptCalls.length
    await stack.botManager.sendChat({
      botId: bot.id,
      chatId: opened.chatId,
      text: 'First message',
    })
    const turn1 = stack.promptCalls
      .slice(promptsBeforeTurn1)
      .find((call) => call.acpSessionId === siblingAcpId)
    const turn1Text = turn1?.blocks
      .filter((b): b is Extract<PromptBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('')
    expect(turn1Text).toContain('This is one of your chats beside the main one ("Renamed Topic"):')
    expect(turn1Text).toContain('# Updated role before turn 1')
    expect(turn1Text).toContain('## Handoff brief from sibling chat')
    expect(turn1Text).toContain('Carry over this context.')
    expect(turn1Text).toContain('First message')

    // After turn 1 (main chat is non-empty), markBotContextDirty must keep main chat's frozen promptPrefixRef intact.
    const mainPrefixBefore = (await stack.readIndexEntry(mainSessionId))?.promptPrefixRef
    expect(mainPrefixBefore).toBeDefined()
    await stack.botManager.update(bot.id, { roleMarkdown: '# Updated role after turn 1' })
    const mainPrefixAfter = (await stack.readIndexEntry(mainSessionId))?.promptPrefixRef
    expect(mainPrefixAfter).toEqual(mainPrefixBefore)

    // When an idle un-sent sibling chat is closed and revived after a pre-turn-1 metadata mutation,
    // reconnect rebuilds and re-freezes the updated prefix instead of reusing a stale snapshot.
    const second = await stack.botManager.openSiblingChat({
      callerSessionId: mainSessionId,
      title: 'Before Revive',
      brief: 'Brief carried across idle revive.',
      startTurn: false,
    })
    const secondAcpId = await stack.acpIdOf(second.sessionId)
    await stack.botManager.renameChat(bot.id, second.chatId, 'After Revive')
    expect((await stack.readIndexEntry(second.sessionId))?.promptPrefixRef).toBeUndefined()

    await stack.sessions.close(second.sessionId)
    await stack.botManager.sendChat({
      botId: bot.id,
      chatId: second.chatId,
      text: 'Wake after idle close',
    })
    const reviveLoad = stack.loadSessionCalls.find((call) => call.acpSessionId === secondAcpId)
    expect(reviveLoad?.options?.systemPromptAppend).toContain(
      'This is one of your chats beside the main one ("After Revive"):',
    )
    expect(reviveLoad?.options?.systemPromptAppend).toContain('Brief carried across idle revive.')
    const refrozen = await stack.readFrozenPrefix(second.sessionId)
    expect(refrozen?.botContext).toContain(
      'This is one of your chats beside the main one ("After Revive"):',
    )
    expect(refrozen?.botContext).toContain('Brief carried across idle revive.')
  })

  it('isolates titles and handoff briefs across parallel open_bot_chat calls in the same turn', async () => {
    const stack = await setupStack()
    const bot = await stack.botManager.create({
      name: 'Parallel Bot',
      handle: 'parallel',
      agentId: 'claude-code',
      roleMarkdown: '# Parallel Bot',
    })
    const { sessionId: mainSessionId } = await stack.botManager.sendMain({
      botId: bot.id,
      text: 'Split into two topics',
    })

    const [alpha, beta] = await Promise.all([
      stack.botManager.openSiblingChat({
        callerSessionId: mainSessionId,
        title: 'Topic Alpha',
        brief: 'Alpha-only handoff context.',
        startTurn: false,
      }),
      stack.botManager.openSiblingChat({
        callerSessionId: mainSessionId,
        title: 'Topic Beta',
        brief: 'Beta-only handoff context.',
        startTurn: false,
      }),
    ])

    const alphaFrozen = await stack.readFrozenPrefix(alpha.sessionId)
    const betaFrozen = await stack.readFrozenPrefix(beta.sessionId)

    expect(alphaFrozen?.botContext).toContain(
      'This is one of your chats beside the main one ("Topic Alpha"):',
    )
    expect(alphaFrozen?.botContext).toContain('Alpha-only handoff context.')
    expect(alphaFrozen?.botContext).not.toContain('Topic Beta')
    expect(alphaFrozen?.botContext).not.toContain('Beta-only handoff context.')

    expect(betaFrozen?.botContext).toContain(
      'This is one of your chats beside the main one ("Topic Beta"):',
    )
    expect(betaFrozen?.botContext).toContain('Beta-only handoff context.')
    expect(betaFrozen?.botContext).not.toContain('Topic Alpha')
    expect(betaFrozen?.botContext).not.toContain('Alpha-only handoff context.')
  })
})
