// Core unit tests for Bots: persistent CRUD, arbitrary MCP Harness selection, 6-step cross-computer
// dispatch pipeline, offline pending queue & online notice, merged reports & unattended limits,
// controlled MCP mandatory confirmation cards, and Layer 3 Bot memory.

import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, HostEvent, Project, SessionSummary } from '@shared/agent-host'
import type { HostBridgeAnswer, HostBridgeCall } from '@shared/host-dispatch'
import { isBotWorkRulesContext } from '@shared/prompt-headers'
import { Attachments } from '../attachments'
import { ATTACHMENT_LIMIT } from '@shared/attachments'
import { storedAttachments } from './request-attachments'
import { SessionToolFiles } from '../session-tools/attachments'
import { SessionToolError } from '../session-tools/errors'
import { handleHostBridgeCall } from '../../main/host-bridge'
import { PortRequestError } from '@shared/port-rpc'
import {
  botDeliveryMerged,
  botDeliveryWaits,
  isBotDeliveryPendingDecision,
  type BotDelivery,
} from '@shared/bot-delivery'
import {
  BOT_WORKSPACE_READ_MAX_BYTES,
  DEFAULT_BOT_LIMITS,
  groupBotAttempts,
  type Bot,
  type BotChangeOutcome,
  type BotHostTarget,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
  type BotWorkSessionState,
} from '@shared/bots'
import type { ModeRank } from '@shared/permission-modes'
import type { RoutineRun } from '@shared/routines'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { BotHandoffDispatchRef, FromDevice, FromSession } from '@shared/thread'
import { HostError } from '../errors'
import { MemoryService } from '../memory/service'
import { RoutinesManager } from '../routines/manager'
import { routinesFile } from '../storage'
import { parseStoredAvatarRig } from '@shared/avatar-rig'
import { AvatarPackStore } from './avatar-packs'
import { QuietBotManager as BotManager } from '../testing/bot-manager'
import { legacyView } from './grants'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'
import { BotStorage, parseMovedRequest } from './storage'
import {
  BotTools,
  CREATE_BOT,
  DELETE_BOT,
  HANDOFF_TO_BOT,
  LIST_BOTS,
  READ_BOT_WORK,
  REQUEST_BOT_TARGET_ACCESS,
  UPDATE_BOT,
  type BotAnswer,
  type BotAsk,
  type BotTargetAccessAnswer,
  type BotTargetAccessAsk,
} from './tools'

// Each BotManager test persists atomic JSON files with fsync; allow headroom under parallel CI I/O.
vi.setConfig({ testTimeout: 20_000 })

function makeHostSettings(overrides: Partial<HostSettings> = {}): HostSettings {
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
    ...overrides,
  }
}

function fakeAgent(
  id: AgentStatus['id'],
  name: string,
  mcpHttp: boolean | null = true,
): AgentStatus {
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
      mcpHttp,
      prompt: null,
    },
  }
}

function makeFakeSessionBridge() {
  let seq = 1
  const sent: {
    sessionId: string
    text: string
    kettu?: true
    from?: FromSession
    portId?: string
    device?: FromDevice
  }[] = []
  const dispatches: Array<{ sessionId: string; requestId: string; status: string }> = []
  const archived: string[] = []
  const deleted: string[] = []
  const dirtyMainSessions: string[] = []
  const notices: Array<{
    sessionId: string
    severity: string
    title: string
    description?: string
    cause?: string
  }> = []
  const refreshReleases: string[] = []
  const deletedBots: string[] = []
  const releasedBots: string[] = []
  const detached: string[] = []
  const reboundHomes: Array<{ botId: string; hostId: string }> = []
  const syncedIdentities: Array<{ botId: string; botName: string; botHandle: string }> = []
  const createdMainTitles: Array<{ sessionId: string; title: string }> = []
  const handoffs: Array<{
    sessionId: string
    entryId: string
    status: string
    summary: string | null
    fromBot?: true
    dispatches?: BotHandoffDispatchRef[]
  }> = []
  const workCount = new Map<string, number>()
  const mainSessions = new Map<string, { botId: string; nonEmpty: boolean }>()
  const repliesBySession = new Map<string, string | null>()
  const runningSessions = new Set<string>()
  const inFrontSessions = new Set<string>()
  const markedRead: string[] = []
  const handoffUpdateErrors = new Set<string>()
  const reports: { sessionId: string; text: string; from: FromSession }[] = []
  const stopped: string[] = []
  const cancelledContinues: string[] = []

  const shownReports: { sessionId: string; text: string; from: FromSession }[] = []
  const bridge: BotSessionBridge = {
    deliverReport: vi.fn(async (sessionId, text, from) => {
      reports.push({ sessionId, text, from })
    }),
    showReport: vi.fn(async (sessionId, text, from) => {
      shownReports.push({ sessionId, text, from })
    }),
    stopSession: vi.fn(async (sessionId) => {
      stopped.push(sessionId)
    }),
    cancelContinue: vi.fn((sessionId) => {
      cancelledContinues.push(sessionId)
    }),
    createMainSession: vi.fn(async ({ bot, title }) => {
      const sessionId = `main-${seq++}`
      mainSessions.set(sessionId, { botId: bot.id, nonEmpty: false })
      createdMainTitles.push({ sessionId, title })
      return { sessionId }
    }),
    createWorkSession: vi.fn(async ({ bot }) => {
      workCount.set(bot.botId, (workCount.get(bot.botId) ?? 0) + 1)
      return { sessionId: `work-${seq++}`, branch: 'feat/demo' }
    }),
    sendMessage: vi.fn(async (sessionId, content, options) => {
      const text = content
        .map((c: { type: string; text?: string }) => (c.type === 'text' ? (c.text ?? '') : ''))
        .join('\n')
      sent.push({
        sessionId,
        text,
        kettu: options?.kettu,
        ...(options?.from ? { from: options.from } : {}),
        ...(options?.portId !== undefined ? { portId: options.portId } : {}),
        ...(options?.device !== undefined ? { device: options.device } : {}),
      })
      const main = mainSessions.get(sessionId)
      if (main) main.nonEmpty = true
    }),
    markBotContextDirty: vi.fn((sessionId) => {
      dirtyMainSessions.push(sessionId)
    }),
    addNotice: vi.fn((sessionId, notice) => {
      notices.push({ sessionId, ...notice })
    }),
    refreshRelease: vi.fn((sessionId) => {
      refreshReleases.push(sessionId)
    }),
    readLatestReply: vi.fn(async (sessionId) =>
      repliesBySession.has(sessionId)
        ? (repliesBySession.get(sessionId) ?? null)
        : `Done reply from ${sessionId}`,
    ),
    archiveSession: vi.fn(async (sessionId) => {
      archived.push(sessionId)
    }),
    deleteSession: vi.fn(async (sessionId) => {
      deleted.push(sessionId)
      mainSessions.delete(sessionId)
    }),
    deleteBotSessions: vi.fn(async (botId) => {
      deletedBots.push(botId)
      const removed: string[] = []
      for (const [sid, meta] of [...mainSessions.entries()]) {
        if (meta.botId === botId) {
          mainSessions.delete(sid)
          deleted.push(sid)
          removed.push(sid)
        }
      }
      return removed
    }),
    // Like the host: chats go, work sessions stay as the user's own.
    releaseBotSessions: vi.fn(async (botId) => {
      releasedBots.push(botId)
      const removed: string[] = []
      for (const [sid, meta] of [...mainSessions.entries()]) {
        if (meta.botId === botId) {
          mainSessions.delete(sid)
          deleted.push(sid)
          removed.push(sid)
        }
      }
      return removed
    }),
    detachSession: vi.fn((sessionId) => {
      detached.push(sessionId)
      return true
    }),
    syncBotIdentity: vi.fn((botId, identity) => {
      syncedIdentities.push({ botId, ...identity })
    }),
    rebindBotSessionsHome: vi.fn(async (botId, hostId) => {
      reboundHomes.push({ botId, hostId })
      const removed: string[] = []
      for (const [sid, meta] of [...mainSessions.entries()]) {
        if (meta.botId === botId) {
          mainSessions.delete(sid)
          deleted.push(sid)
          removed.push(sid)
        }
      }
      return removed
    }),
    countBotWorkSessions: (botId) => workCount.get(botId) ?? 0,
    countBotMainSessions: (botId) =>
      [...mainSessions.values()].filter((m) => m.botId === botId && m.nonEmpty).length,
    isBotMainNonEmpty: (sessionId) => mainSessions.get(sessionId)?.nonEmpty ?? false,
    isSessionRunning: (sessionId) => runningSessions.has(sessionId),
    isSessionInFront: (sessionId) => inFrontSessions.has(sessionId),
    markRead: vi.fn((sessionId) => {
      markedRead.push(sessionId)
    }),
    upsertReceiptJob: vi.fn((sessionId, _botId, entry) => {
      dispatches.push({ sessionId, requestId: entry.requestId, status: entry.status })
    }),
    addHandoffEntry: vi.fn((sessionId, entry) => {
      const entryId = `handoff-${seq++}`
      handoffs.push({
        sessionId,
        entryId,
        status: 'sent',
        summary: null,
        ...(entry.fromBot ? { fromBot: true } : {}),
      })
      return entryId
    }),
    updateHandoffEntry: vi.fn((sessionId, entryId, changes) => {
      if (handoffUpdateErrors.has(sessionId)) {
        throw new Error(`Source session ${sessionId} is gone`)
      }
      const row = handoffs.find((h) => h.sessionId === sessionId && h.entryId === entryId)
      if (row) {
        row.status = changes.status
        row.summary = changes.summary
        if (changes.dispatches !== undefined) {
          row.dispatches = changes.dispatches
        }
      }
    }),
  }
  return {
    bridge,
    sent,
    dispatches,
    archived,
    deleted,
    dirtyMainSessions,
    notices,
    refreshReleases,
    deletedBots,
    releasedBots,
    detached,
    reboundHomes,
    syncedIdentities,
    createdMainTitles,
    handoffs,
    repliesBySession,
    runningSessions,
    inFrontSessions,
    markedRead,
    handoffUpdateErrors,
    reports,
    shownReports,
    stopped,
    cancelledContinues,
  }
}

describe('BotManager & BotTools', () => {
  let tmpDir: string
  let events: HostEvent[]
  let remoteTargets: BotHostTarget[]
  let remoteCalls: BotRemoteCall[]
  let manager: BotManager
  let sessions: ReturnType<typeof makeFakeSessionBridge>
  let settings: HostSettings
  let revealed: Array<{ targetPath: string; isDirectory: boolean }>
  let remoteHook:
    | ((call: BotRemoteCall) => BotRemoteAnswer | Promise<BotRemoteAnswer | undefined> | undefined)
    | null

  beforeEach(async () => {
    remoteHook = null
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-test-'))
    events = []
    remoteCalls = []
    revealed = []
    remoteTargets = [
      {
        hostId: 'host-linux',
        name: 'Linux Build Box',
        platform: 'linux',
        online: false,
        self: false,
        projects: [{ path: '/srv/api', name: 'api' }],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: null,
      },
    ]
    sessions = makeFakeSessionBridge()
    settings = makeHostSettings()
    const projects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ]
    const agents: AgentStatus[] = [
      fakeAgent('claude-code', 'Claude Code', true),
      fakeAgent('codex', 'Codex', true),
      fakeAgent('opencode', 'OpenCode', true),
      fakeAgent('gemini', 'Gemini CLI', false),
    ]
    manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => agents,
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        remoteCalls.push(call)
        const hooked = await remoteHook?.(call)
        if (hooked) return hooked
        if (call.kind === 'list_targets') return { ok: true, data: remoteTargets }
        if (call.kind === 'dispatch_session') {
          const target = remoteTargets.find((t) => t.hostId === call.hostId)
          if (!target?.online) return { ok: false, code: 'offline', message: 'offline' }
          return {
            ok: true,
            data: { sessionId: `remote-sess-${remoteCalls.length}`, branch: 'main' },
          }
        }
        if (call.kind === 'read_session_reply') return { ok: true, data: 'Remote build green' }
        return { ok: true, data: null }
      },
      emit: (event) => events.push(event),
      revealPath: async (targetPath, isDirectory) => {
        revealed.push({ targetPath, isDirectory })
        return true
      },
      log: () => {},
      reportDebounceMs: 10,
    })
    await manager.load()
  })

  afterEach(async () => {
    // Disposing writes the runtime file, which must finish before the folder goes.
    await manager.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('creates a Bot on any enabled harness with MCP, refusing a taken handle or a harness without MCP', async () => {
    const bot = await manager.create({
      name: '研发管家',
      handle: 'dev',
      agentId: 'opencode',
      description: '跨电脑协调项目',
      roleMarkdown: '# Role\n管项目',
    })
    expect(bot.handle).toBe('dev')
    expect(bot.agentId).toBe('opencode')
    expect(bot.roleMarkdown).toContain('管项目')

    // Reject duplicate handle.
    await expect(
      manager.create({ name: '另一个', handle: 'dev', agentId: 'claude-code' }),
    ).rejects.toThrow(/already exists/i)

    // Reject Harness without HTTP MCP support.
    await expect(
      manager.create({ name: '无 MCP', handle: 'nomcp', agentId: 'gemini' }),
    ).rejects.toThrow(/MCP/i)

    // Custom avatar upload (valid PNG) and read-back.
    const tinyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')
    const updated = await manager.avatars.upload(bot.id, 'image/png', tinyPng)
    expect(updated.avatar.kind).toBe('image')
    const dataUrl = await manager.avatars.read(bot.id)
    expect(dataUrl?.dataUrl).toMatch(/^data:image\/png;base64,/)

    // Devices keep an image by its file's name, so another image of the same type has another name.
    const before = (updated.avatar as { file: string }).file
    const second = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]).toString(
      'base64',
    )
    const changed = await manager.avatars.upload(bot.id, 'image/png', second)
    const after = (changed.avatar as { file: string }).file
    expect(after).not.toBe(before)
    // A device that still asks for the old file gets the new image, and the old one is gone.
    expect(await manager.avatars.read(bot.id, before)).toEqual({
      dataUrl: `data:image/png;base64,${second}`,
    })
    const dir = path.join(tmpDir, 'bots', bot.id)
    const kept = (await readdir(dir)).filter((name) => name.startsWith('avatar'))
    expect(kept).toEqual([after])
    // The same image again keeps its file.
    await manager.avatars.upload(bot.id, 'image/png', second)
    expect((await manager.avatars.read(bot.id))?.dataUrl).toBe(`data:image/png;base64,${second}`)
  })

  it('applies desktop-installed avatar pack bundles to a remote/WSL2 Bot without local pack installation (#8209)', async () => {
    const bot = await manager.create({
      name: 'WSL2 Bot',
      handle: 'wslbot',
      agentId: 'claude-code',
    })

    // Simulate a separate desktop host with packs installed while the Bot's own host has none.
    const desktopDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-desktop-packs-'))
    try {
      const enc = (s: string) => new TextEncoder().encode(s)
      const idleSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="36" fill="currentColor"/></svg>'
      const workSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="20" y="20" width="60" height="60" fill="currentColor"/></svg>'
      const desktopPacks = new AvatarPackStore(desktopDir)

      const installedTinted = await desktopPacks.installFromFiles(
        [
          {
            path: 'avatars.json',
            bytes: enc(
              JSON.stringify({
                format: 1,
                id: 'micah',
                version: '1.0.0',
                name: 'Micah',
                description: 'Desktop pack',
                avatars: [
                  {
                    id: 'alex',
                    name: 'Alex',
                    mode: 'tinted',
                    defaultPalette: 'indigo',
                    states: {
                      idle: 'assets/alex-idle.svg',
                      working: 'assets/alex-working.svg',
                    },
                  },
                ],
              }),
            ),
          },
          { path: 'assets/alex-idle.svg', bytes: enc(idleSvg) },
          { path: 'assets/alex-working.svg', bytes: enc(workSvg) },
        ],
        { kind: 'local', path: '/tmp/micah' },
      )
      expect(installedTinted.ok).toBe(true)

      // Target host has no packs installed, so applying without a bundle fails with not_found.
      expect(await manager.avatarPacks.list()).toEqual([])
      await expect(
        manager.avatars.applyPack(bot.id, 'micah', 'alex', 'amber'),
      ).rejects.toMatchObject({ code: 'not_found' })

      // Transferring the bundle from desktop host writes self-contained state files to the Bot dir.
      const bundle = await desktopPacks.readAvatarBundle('micah', 'alex')
      expect(bundle).not.toBeNull()
      const applied = await manager.avatars.applyPack(bot.id, 'micah', 'alex', 'amber', bundle!)
      expect(applied.avatar).toEqual({
        kind: 'pack',
        packId: 'micah',
        avatarId: 'alex',
        mode: 'tinted',
        palette: 'amber',
        file: expect.stringMatching(/^avatar-idle\.[0-9a-f]{12}\.svg$/),
        stateFiles: {
          idle: expect.stringMatching(/^avatar-idle\.[0-9a-f]{12}\.svg$/),
          working: expect.stringMatching(/^avatar-working\.[0-9a-f]{12}\.svg$/),
        },
      })
      const states = (applied.avatar as { stateFiles: { idle: string; working: string } })
        .stateFiles

      // Even after uninstalling the pack on the desktop host, the target Bot serves every state.
      await desktopPacks.remove('micah')
      const idleRead = await manager.avatars.read(bot.id, states.idle)
      const workingRead = await manager.avatars.read(bot.id, states.working)
      expect(idleRead?.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/)
      expect(workingRead?.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/)
      expect(idleRead?.dataUrl).not.toBe(workingRead?.dataUrl)

      // Also verify a rigged fullBleed pack with sprite assets transfers cleanly and cleans old files.
      const installedRig = await desktopPacks.installFromFiles(
        [
          {
            path: 'avatars.json',
            bytes: enc(
              JSON.stringify({
                format: 1,
                id: 'rig-pack',
                version: '1.0.0',
                name: 'Rig Pack',
                description: 'Rigged desktop pack',
                avatars: [
                  {
                    id: 'ghost',
                    name: 'Ghost',
                    mode: 'fullBleed',
                    states: { idle: 'assets/ghost-idle.svg' },
                    rig: {
                      v: 1,
                      box: [0, 0, 128, 128],
                      bg: '#F4F0FF',
                      body: {
                        o: [64, 78],
                        shapes: [
                          {
                            k: 'sprite',
                            asset: 'assets/ghost-body.svg',
                            x: 0,
                            y: 0,
                            w: 128,
                            h: 128,
                          },
                        ],
                      },
                    },
                  },
                ],
              }),
            ),
          },
          { path: 'assets/ghost-idle.svg', bytes: enc(idleSvg) },
          { path: 'assets/ghost-body.svg', bytes: enc(workSvg) },
        ],
        { kind: 'local', path: '/tmp/rig-pack' },
      )
      expect(installedRig.ok).toBe(true)
      const rigBundle = await desktopPacks.readAvatarBundle('rig-pack', 'ghost')
      expect(rigBundle).not.toBeNull()

      const rigged = await manager.avatars.applyPack(
        bot.id,
        'rig-pack',
        'ghost',
        undefined,
        rigBundle!,
      )
      expect(rigged.avatar).toEqual({
        kind: 'pack',
        packId: 'rig-pack',
        avatarId: 'ghost',
        mode: 'fullBleed',
        file: expect.stringMatching(/^avatar-idle\.[0-9a-f]{12}\.svg$/),
        stateFiles: { idle: expect.stringMatching(/^avatar-idle\.[0-9a-f]{12}\.svg$/) },
        rigFile: expect.stringMatching(/^avatar-rig\.[0-9a-f]{12}\.json$/),
        rigAssets: [expect.stringMatching(/^avatar-rig-0\.[0-9a-f]{12}\.svg$/)],
      })
      const { rigFile, rigAssets } = rigged.avatar as { rigFile: string; rigAssets: string[] }
      const left = (await readdir(path.join(tmpDir, 'bots', bot.id))).filter((name) =>
        name.startsWith('avatar'),
      )
      expect(left).not.toContain(states.working)
      const rigData = await manager.avatars.read(bot.id, rigFile)
      expect(rigData?.dataUrl).toMatch(/^data:application\/json;base64,/)
      const parsedRig = parseStoredAvatarRig(rigData!.dataUrl)
      expect(parsedRig?.body.shapes[0]).toMatchObject({ k: 'sprite', asset: rigAssets[0] })
      const spriteData = await manager.avatars.read(bot.id, rigAssets[0]!)
      expect(spriteData?.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/)

      // Reject unsafe transferred bundles directly in BotManager without clobbering existing avatar.
      await expect(
        manager.avatars.applyPack(bot.id, 'rig-pack', 'ghost', undefined, {
          mode: 'fullBleed',
          files: {
            idle: {
              mime: 'image/svg+xml',
              dataBase64: Buffer.from('<svg><script>alert(1)</script></svg>').toString('base64'),
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'invalid_params' })
      expect((await manager.get(bot.id)).avatar).toEqual(rigged.avatar)
    } finally {
      await rm(desktopDir, { recursive: true, force: true })
    }
  })

  it('syncs existing session identity snapshots when renaming a Bot or changing its handle', async () => {
    const bot = await manager.create({
      name: 'OldBot',
      handle: 'oldbot',
      agentId: 'claude-code',
    })
    expect(sessions.syncedIdentities).toEqual([])

    // 修改名称触发 syncBotIdentity，并广播带有新名称的 bot.changed。
    await manager.update(bot.id, { name: 'NewBot' })
    expect(sessions.syncedIdentities).toEqual([
      { botId: bot.id, botName: 'NewBot', botHandle: 'oldbot' },
    ])
    expect(events.at(-1)).toMatchObject({
      type: 'bot.changed',
      bot: { id: bot.id, name: 'NewBot', handle: 'oldbot' },
    })

    // 修改 handle 同样触发 syncBotIdentity。
    await manager.update(bot.id, { handle: 'newbot' })
    expect(sessions.syncedIdentities).toEqual([
      { botId: bot.id, botName: 'NewBot', botHandle: 'oldbot' },
      { botId: bot.id, botName: 'NewBot', botHandle: 'newbot' },
    ])

    // 仅修改非身份字段或传入相同名称/handle 时，不重复触发同步。
    await manager.update(bot.id, { description: 'Only description changed' })
    await manager.update(bot.id, { name: 'NewBot', handle: 'newbot' })
    expect(sessions.syncedIdentities).toHaveLength(2)
  })

  it('dedupes, queues, keeps work for an offline host, starts it on reconnect and merges reports', async () => {
    const bot = await manager.create({
      name: '管家',
      handle: 'mgr',
      agentId: 'claude-code',
      grants: [
        { kind: 'computer', hostId: null, level: 'write' },
        { kind: 'computer', hostId: 'host-linux', level: 'write' },
      ],
      limits: { maxConcurrent: 1, maxDaily: 5, timeLimitMinutes: 30, maxUnattendedRounds: 2 },
    })
    await manager.sendMain({ botId: bot.id, text: '帮我看下两个项目' })
    expect(sessions.bridge.createMainSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceScoped: true,
        title: '帮我看下两个项目',
      }),
    )
    expect(sessions.sent[0]?.text).toBe('帮我看下两个项目')
    expect(sessions.sent[0]?.text).not.toContain('<kettu-bot-context>')
    const preamble = await manager.mainContextPreamble(bot.id)
    expect(preamble).toContain('<kettu-bot-context>')
    expect(preamble).toContain('Bot’s own folder')
    expect(preamble).toContain('## Grants')
    expect(preamble).toContain('list_targets')
    expect(preamble).toContain('start_session')
    expect(preamble).toContain('read_bot_work')

    // Updating role instructions marks the existing main session dirty for hidden wire refresh.
    await manager.update(bot.id, { roleMarkdown: 'Focus on P0 bugs first.' })
    expect(sessions.dirtyMainSessions).toContain(sessions.sent[0]?.sessionId)

    // 1. Local dispatch + idempotent dedupKey.
    const r1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '修复登录',
      prompt: 'Fix login bug',
      dedupKey: 'pr-42',
    })
    expect(r1.status).toBe('running')
    const r1Dup = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '修复登录重复',
      prompt: 'Fix login bug again',
      dedupKey: 'pr-42',
    })
    expect(r1Dup.id).toBe(r1.id)

    // 2. Per-Bot concurrency cap (1) queues subsequent work.
    const r2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '补充单测',
      prompt: 'Add unit tests',
    })
    expect(r2.status).toBe('queued')

    // 3. Offline remote host holds work locally as waiting_host.
    const rOffline = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/api',
      title: '跑集成测试',
      prompt: 'Run integration tests',
    })
    expect(rOffline.status).toBe('waiting_host')

    // 4. Remote host reconnect starts the waiting work on its own; the slot is taken, so it queues.
    remoteTargets[0]!.online = true
    await manager.onRemoteEvent({
      kind: 'host_online',
      hostId: 'host-linux',
      hostName: 'Linux Build Box',
    })
    expect((await manager.workOf(bot.id)).find((w) => w.id === rOffline.id)?.status).toBe('queued')

    // 5. waiting_user marks needs_you without waking the main conversation.
    const sentBeforeWait = sessions.sent.length
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    expect((await manager.get(bot.id)).status).toBe('needs_you')
    await new Promise((r) => setTimeout(r, 30))
    expect(sessions.sent.length).toBe(sentBeforeWait)

    // 6. Completing r1 drains queued r2 and coalesces the completion report into main.
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await new Promise((r) => setTimeout(r, 30))
    const work = await manager.workOf(bot.id)
    expect(work.find((w) => w.id === r1.id)?.status).toBe('delivered')
    expect(work.find((w) => w.id === r2.id)?.status).toBe('running')
    expect(sessions.sent.some((s) => s.kettu && s.text.includes('Bot work report'))).toBe(true)

    // 7. After r2 finishes, the queue starts rOffline on the remote host.
    await manager.onLocalSessionUpdate({
      sessionId: work.find((w) => w.id === r2.id)!.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(async () => {
      const started = (await manager.workOf(bot.id)).find((w) => w.id === rOffline.id)
      expect(started?.status).toBe('running')
      expect(started?.sessionId).toMatch(/^remote-sess-/)
    })

    // 8. One-click archive of completed sessions.
    const arch = await manager.archiveDone(bot.id)
    expect(arch.archived).toBe(2)

    // 9. Deleting a Bot stops the work it still runs and hands the work sessions it ran in
    // projects, here and on other computers, to the user; nothing of them is deleted.
    const r2SessionId = work.find((w) => w.id === r2.id)!.sessionId!
    const remoteSessionId = (await manager.workOf(bot.id)).find(
      (w) => w.id === rOffline.id,
    )!.sessionId!
    await manager.delete(bot.id)
    expect(sessions.releasedBots).toContain(bot.id)
    expect(sessions.deletedBots).not.toContain(bot.id)
    expect(sessions.deleted).not.toContain(r1.sessionId)
    expect(sessions.deleted).not.toContain(r2SessionId)
    expect(remoteCalls).toContainEqual({
      kind: 'stop_session',
      hostId: 'host-linux',
      sessionId: remoteSessionId,
    })
    expect(remoteCalls).toContainEqual({
      kind: 'detach_session',
      hostId: 'host-linux',
      sessionId: remoteSessionId,
    })
    expect(remoteCalls.some((call) => call.kind === 'delete_session')).toBe(false)
  })

  it('makes create_bot, update_bot and delete_bot wait for a confirmation card, one proposal at a time', async () => {
    let pendingResolve: ((answer: BotAnswer) => void) | null = null
    const asks: BotAsk[] = []
    const settled: Array<{ entryId: string; kind: string }> = []

    const tools = new BotTools({
      list: () => manager.list(),
      get: (id) => manager.get(id),
      findByHandle: (handle) => {
        const b = manager.findByHandle(handle)
        return b
          ? {
              ...b,
              ...legacyView(b),
              roleMarkdown: '',
              status: 'idle',
              unread: b.unread === true,
              activeCount: 0,
              needsYouCount: 0,
              pendingHostCount: 0,
              todayCount: 0,
              memoryCount: 0,
              lastActivityAt: null,
            }
          : null
      },
      create: (d) => manager.create(d),
      update: (id, c) => manager.update(id, c),
      delete: (id) => manager.delete(id),
      workOf: (id) => manager.workOf(id),
      handoff: (p) => manager.handoff(p),
      countSessions: (id) => manager.countSessions(id),
      allowAgentHandoff: () => settings.bots?.allowAgentHandoff !== false,
      botIdOfSession: (sid) => manager.botIdOfMainSession(sid),
      sessionAgent: () => 'claude-code',
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      ask: (_sid, ask) => {
        asks.push(ask)
        const entryId = `card-${asks.length}`
        const answer = new Promise<BotAnswer>((resolve) => {
          pendingResolve = resolve
        })
        return { entryId, answer }
      },
      settle: (_sid, entryId, outcome) => settled.push({ entryId, kind: outcome.kind }),
    })

    const caller = { sessionId: 'user-sess-1', project: '/Users/dev/app' }

    // Proposing create_bot shows a confirmation card and rejects concurrent proposals.
    const createPromise = tools.call(caller, CREATE_BOT, {
      name: 'PR 审查官',
      handle: 'reviewer',
      grants: [{ kind: 'computer', hostId: null, level: 'read' }],
    })
    expect(asks).toHaveLength(1)
    expect(asks[0]?.action).toBe('create')

    const secondTry = await tools.call(caller, CREATE_BOT, { name: '第二个', handle: 'second' })
    expect(secondTry.isError).toBe(true)

    pendingResolve!({ decision: 'confirm' })
    const createdRes = await createPromise
    expect(createdRes.isError).toBeUndefined()
    expect(settled.at(-1)?.kind).toBe('done')

    // list_bots returns the newly created Bot.
    const listRes = await tools.call(caller, LIST_BOTS, {})
    expect((listRes.content[0] as { text: string }).text).toContain('@reviewer')

    // Declined update_bot leaves the Bot unchanged.
    const updPromise = tools.call(caller, UPDATE_BOT, { bot: '@reviewer', name: '改名失败' })
    await new Promise((r) => setTimeout(r, 0))
    pendingResolve!({ decision: 'decline' })
    const updRes = await updPromise
    expect((updRes.content[0] as { text: string }).text).toContain('declined')
    expect(manager.findByHandle('reviewer')?.name).toBe('PR 审查官')

    // handoff_to_bot honors the allowAgentHandoff setting.
    settings.bots = { maxConcurrent: 6, allowAgentHandoff: false }
    const deniedHandoff = await tools.call(caller, HANDOFF_TO_BOT, {
      bot: 'reviewer',
      text: '帮看下这段 diff',
    })
    expect(deniedHandoff.isError).toBe(true)

    // delete_bot proposes permanent deletion without a keepSessions toggle and removes the Bot upon confirmation.
    const delPromise = tools.call(caller, DELETE_BOT, { bot: 'reviewer' })
    await new Promise((r) => setTimeout(r, 0))
    expect(asks.at(-1)?.action).toBe('delete')
    expect(asks.at(-1)?.bot.keepSessions).toBeUndefined()
    pendingResolve!({ decision: 'confirm' })
    const delRes = await delPromise
    expect(delRes.isError).toBeUndefined()
    expect(manager.findByHandle('reviewer')).toBeNull()
  })

  it('refuses a create_bot or update_bot the host would refuse before any card, and tags a late failure', async () => {
    const asks: BotAsk[] = []
    const settled: BotChangeOutcome[] = []
    let pendingResolve: ((answer: BotAnswer) => void) | null = null
    const tools = new BotTools({
      list: () => manager.list(),
      get: (id) => manager.get(id),
      findByHandle: () => null,
      create: (d) => manager.create(d),
      update: (id, c) => manager.update(id, c),
      checkCreate: (d) => manager.checkCreate(d),
      checkUpdate: (id, c) => manager.checkUpdate(id, c),
      delete: (id) => manager.delete(id),
      workOf: (id) => manager.workOf(id),
      handoff: (p) => manager.handoff(p),
      countSessions: (id) => manager.countSessions(id),
      allowAgentHandoff: () => true,
      botIdOfSession: () => null,
      sessionAgent: () => 'claude-code',
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      ask: (_sid, ask) => {
        asks.push(ask)
        const answer = new Promise<BotAnswer>((resolve) => {
          pendingResolve = resolve
        })
        return { entryId: `card-${asks.length}`, answer }
      },
      settle: (_sid, _entryId, outcome) => settled.push(outcome),
    })
    const caller = { sessionId: 'user-sess-1', project: '/Users/dev/app' }
    const scout = await manager.create({ name: 'Scout', handle: 'scout', agentId: 'claude-code' })
    const other = await manager.create({ name: 'Other', handle: 'other', agentId: 'claude-code' })

    const taken = await tools.call(caller, CREATE_BOT, { name: 'Scout 2', handle: 'scout' })
    expect(taken.isError).toBe(true)
    expect((taken.content[0] as { text: string }).text).toContain('@scout already exists')

    const rename = await tools.call(caller, UPDATE_BOT, { bot: other.id, handle: 'scout' })
    expect(rename.isError).toBe(true)

    const unsafe = await tools.call(caller, CREATE_BOT, {
      name: 'Rooted',
      grants: [{ kind: 'folder', hostId: null, path: '/', level: 'read' }],
    })
    expect(unsafe.isError).toBe(true)
    expect(asks).toHaveLength(0)
    expect((await manager.list()).bots.map((b) => b.id).sort()).toEqual([scout.id, other.id].sort())

    // A handle taken while the card waits still fails, tagged so the card says why.
    const late = tools.call(caller, CREATE_BOT, { name: 'Late', handle: 'late' })
    await vi.waitFor(() => expect(asks).toHaveLength(1))
    await manager.update(other.id, { handle: 'late' })
    pendingResolve!({ decision: 'confirm' })
    expect((await late).isError).toBe(true)
    expect(settled.at(-1)).toMatchObject({ kind: 'failed', reason: 'handle_taken', handle: 'late' })
  })

  it('rejects duplicate Bot handles on create and update with structured handle_taken metadata (#7380)', async () => {
    const first = await manager.create({ name: 'First', handle: 'bot', agentId: 'claude-code' })
    const second = await manager.create({ name: 'Second', handle: 'dev', agentId: 'claude-code' })

    const createDup = await manager
      .create({ name: 'Third', handle: 'BOT', agentId: 'claude-code' })
      .catch((error: unknown) => error)
    expect(createDup).toBeInstanceOf(HostError)
    expect(createDup).toMatchObject({
      code: 'conflict',
      data: { reason: 'handle_taken', handle: 'bot' },
    })

    // Updating a Bot with its own handle (different case) succeeds.
    const unchanged = await manager.update(first.id, { handle: 'BOT' })
    expect(unchanged.handle).toBe('bot')

    // Updating another Bot to a taken handle fails with structured handle_taken metadata.
    const updateDup = await manager
      .update(second.id, { handle: 'BOT' })
      .catch((error: unknown) => error)
    expect(updateDup).toBeInstanceOf(HostError)
    expect(updateDup).toMatchObject({
      code: 'conflict',
      data: { reason: 'handle_taken', handle: 'bot' },
    })
  })

  it("reads and writes a Bot's memory layer, builds its index and undoes a save", async () => {
    const memory = new MemoryService({
      root: path.join(tmpDir, 'memory'),
      log: () => {},
      projects: () => [],
      claudeAgents: () => [],
    })
    await memory.load()
    const scope = { layer: 'bot' as const, botId: 'bot-aabbcc112233' }
    const saved = await memory.save(
      scope,
      null,
      {
        title: '优先跑 Mac Studio',
        description: 'iOS 编译和模拟器任务默认路由到 Mac Studio',
        body: 'Mac Studio 已安装 Xcode 16 与所有模拟器镜像。',
      },
      { agentId: 'claude-code', sessionId: 'main-1' },
    )
    const entries = await memory.list(scope)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.title).toBe('优先跑 Mac Studio')

    const idx = await memory.botIndex(scope.botId)
    expect(idx).toContain('优先跑 Mac Studio')

    // Undo removes the entry cleanly.
    expect(await memory.undo(saved.undo)).toBe('undone')
    expect(await memory.list(scope)).toHaveLength(0)
  })

  it('tracks non-empty main threads across resetMain and countSessions, and keeps work sessions on delete', async () => {
    const bot = await manager.create({
      name: 'Release Lead',
      handle: 'rel',
      agentId: 'claude-code',
    })

    // Fresh Bot with no main thread or untouched empty main thread counts as 0 sessions.
    expect(await manager.countSessions(bot.id)).toBe(0)
    const emptyMainId = await manager.ensureMainSession(bot.id)
    expect(await manager.countSessions(bot.id)).toBe(0)

    // Resetting an untouched empty main thread deletes it rather than archiving an empty orphan.
    await manager.resetMain(bot.id)
    expect(sessions.deleted).toContain(emptyMainId)
    expect(sessions.archived).not.toContain(emptyMainId)

    // Sending a message makes main non-empty and derives a concise title from the first line.
    const first = await manager.sendMain({
      botId: bot.id,
      text: 'Prepare release checklist\nInclude changelog verification',
    })
    expect(sessions.createdMainTitles.at(-1)).toEqual({
      sessionId: first.sessionId,
      title: 'Prepare release checklist',
    })
    expect(await manager.countSessions(bot.id)).toBe(1)

    // Resetting a non-empty main thread keeps it as a chat to carry on, still counted.
    await manager.resetMain(bot.id)
    expect(sessions.archived).not.toContain(first.sessionId)
    expect(await manager.countSessions(bot.id)).toBe(1)

    // Starting a second main thread + dispatching a local work session counts all 3.
    const second = await manager.sendMain({ botId: bot.id, text: 'Audit CI failures' })
    // Deleting a Bot removes its active and reset-archived chats; its work session stays.
    const workReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Check flaky tests',
      prompt: 'Inspect CI logs',
    })
    expect(await manager.countSessions(bot.id)).toBe(3)

    await manager.delete(bot.id)
    expect(sessions.releasedBots).toContain(bot.id)
    expect(sessions.deleted).toContain(first.sessionId)
    expect(sessions.deleted).toContain(second.sessionId)
    expect(sessions.deleted).not.toContain(workReq.sessionId)

    // Asked not to keep them, deleting a Bot also deletes its work, here and on other computers.
    remoteTargets[0]!.online = true
    const bot2 = await manager.create({
      name: 'Temp Bot',
      handle: 'temp',
      agentId: 'claude-code',
      grants: [{ kind: 'computer', hostId: 'host-linux', level: 'write' }],
    })
    const m1 = await manager.sendMain({ botId: bot2.id, text: 'First main turn' })
    await manager.resetMain(bot2.id)
    const m2 = await manager.sendMain({ botId: bot2.id, text: 'Second main turn' })
    const remoteReq = await manager.dispatch({
      botId: bot2.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/api',
      title: 'Remote check',
      prompt: 'Inspect remote logs',
    })
    await manager.delete(bot2.id, false)
    expect(sessions.deletedBots).toContain(bot2.id)
    expect(sessions.deleted).toContain(m1.sessionId)
    expect(sessions.deleted).toContain(m2.sessionId)
    expect(remoteCalls).toContainEqual({
      kind: 'delete_session',
      hostId: 'host-linux',
      sessionId: remoteReq.sessionId,
    })
  })

  it('exports a Bot with its chats, memory and space, then deletes its memory and turns off its Routines', async () => {
    const isolatedDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-export-'))
    const memoryRoot = path.join(isolatedDir, 'memory')
    const isolatedSessions = makeFakeSessionBridge()
    const offRoutines: string[] = []
    const local = new BotManager({
      userDataPath: isolatedDir,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => settings,
      projects: () => [],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: {
        ...isolatedSessions.bridge,
        botChatTurns: async () => [
          {
            title: 'Fix login',
            createdAt: 1_700_000_000_000,
            turns: [
              {
                number: 1,
                user: 'Fix the login retry',
                assistant: 'Done.',
                agentId: 'claude-code',
              },
            ],
          },
        ],
      },
      remote: async (): Promise<BotRemoteAnswer> => ({ ok: true, data: null }),
      memoryDir: (botId) => path.join(memoryRoot, botId),
      disableRoutines: async (botId) => {
        offRoutines.push(botId)
      },
      emit: () => {},
      log: () => {},
    })
    try {
      await local.load()
      const bot = await local.create({
        name: 'Dev',
        handle: 'dev',
        agentId: 'claude-code',
        roleMarkdown: 'You run the app repository.',
      })
      const memoryDir = path.join(memoryRoot, bot.id)
      await mkdir(memoryDir, { recursive: true })
      await writeFile(path.join(memoryDir, 'release.md'), 'Ship on Fridays')
      const space = path.join(isolatedDir, 'bots', bot.id, 'workspace')
      await mkdir(space, { recursive: true })
      await writeFile(path.join(space, 'notes.md'), 'todo')

      const { fileName, bytes } = await local.export(bot.id)
      expect(fileName).toMatch(/^Dev-\d{4}-\d{2}-\d{2}\.zip$/)
      const zip = await JSZip.loadAsync(bytes)
      const definition = JSON.parse(await zip.file('bot.json')!.async('string')) as Record<
        string,
        unknown
      >
      expect(definition.handle).toBe('dev')
      expect(definition).not.toHaveProperty('mainSessionId')
      expect(await zip.file('ROLE.md')!.async('string')).toContain('app repository')
      expect(await zip.file('memory/release.md')!.async('string')).toBe('Ship on Fridays')
      expect(await zip.file('space/notes.md')!.async('string')).toBe('todo')
      const chat = await zip.file('chats/01 Fix login.md')!.async('string')
      expect(chat).toContain('Fix the login retry')
      expect(chat).toContain('Done.')

      await local.delete(bot.id)
      await expect(stat(memoryDir)).rejects.toThrow()
      expect(offRoutines).toEqual([bot.id])
    } finally {
      await local.dispose()
      await rm(isolatedDir, { recursive: true, force: true })
    }
  })

  it('migrates legacy targets to grants and enforces grants on dispatch, preamble and external routing', async () => {
    // 1. A new Bot without grants gets every project on this computer, read-write files.
    const localBot = await manager.create({
      name: 'Local Bot',
      handle: 'localbot',
      agentId: 'claude-code',
    })
    expect(localBot.grants).toEqual([{ kind: 'computer', hostId: null, level: 'full' }])

    const emptySelected = await manager.create({
      name: 'Empty Selected',
      handle: 'emptysel',
      agentId: 'claude-code',
      grants: [],
    })
    expect(emptySelected.grants).toEqual([])

    // 2. Legacy bot.json: empty targets -> this computer; a target list -> project grants at the old scope.
    const legacyEmptyDir = path.join(tmpDir, 'bots', 'bot-legacy0001')
    const legacyListDir = path.join(tmpDir, 'bots', 'bot-legacy0002')
    await mkdir(legacyEmptyDir, { recursive: true })
    await mkdir(legacyListDir, { recursive: true })
    const baseLegacy = {
      description: '',
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
      agentId: 'claude-code',
      model: null,
      effort: null,
      scope: { level: 'edit', web: true },
      limits: { maxConcurrent: 2, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 5 },
      paused: false,
      mainSessionId: null,
      createdAt: 100,
      updatedAt: 100,
    }
    await writeFile(
      path.join(legacyEmptyDir, 'bot.json'),
      JSON.stringify({
        ...baseLegacy,
        id: 'bot-legacy0001',
        name: 'Legacy Empty',
        handle: 'legacyempty',
        targets: [],
      }),
    )
    await writeFile(
      path.join(legacyListDir, 'bot.json'),
      JSON.stringify({
        ...baseLegacy,
        id: 'bot-legacy0002',
        name: 'Legacy List',
        handle: 'legacylist',
        targets: [{ hostId: null, projectPath: '/Users/dev/app', projectName: 'app' }],
      }),
    )

    // Reload a fresh BotManager against the same userDataPath to verify migration.
    remoteTargets = [
      {
        hostId: 'host-linux',
        name: 'Linux Build Box',
        platform: 'linux',
        online: true,
        self: false,
        projects: [
          { path: '/srv/api', name: 'api' },
          { path: '/srv/secret', name: 'secret' },
        ],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: null,
      },
      {
        hostId: 'host-win',
        name: 'Windows GPU Box',
        platform: 'win32',
        online: true,
        self: false,
        projects: [{ path: 'C:\\Work\\Model', name: 'Model' }],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: null,
      },
    ]
    const projects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
      { path: '/Users/dev/other', name: 'other', missing: false, lastOpenedAt: 1000 },
    ]
    const reloaded = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => [
        fakeAgent('claude-code', 'Claude Code', true),
        fakeAgent('codex', 'Codex', true),
      ],
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') return { ok: true, data: remoteTargets }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: `remote-${remoteCalls.length}`, branch: null } }
        }
        return { ok: true, data: null }
      },
      emit: (event) => events.push(event),
      log: () => {},
      reportDebounceMs: 10,
    })
    try {
      await reloaded.load()
      const migratedEmpty = await reloaded.get('bot-legacy0001')
      const migratedList = await reloaded.get('bot-legacy0002')
      expect(migratedEmpty.grants).toEqual([{ kind: 'computer', hostId: null, level: 'full' }])
      expect(migratedList.grants).toEqual([
        { kind: 'project', hostId: null, path: '/Users/dev/app', name: 'app', level: 'full' },
      ])

      // 3. A computer grant allows local registered projects (including normalized paths),
      //    rejects remote hosts, and rejects arbitrary unregistered paths.
      const okLocal = await reloaded.dispatch({
        botId: localBot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app/',
        title: 'Local task',
        prompt: 'Inspect app',
      })
      expect(okLocal.projectPath).toBe('/Users/dev/app')
      expect(okLocal.status).toBe('running')

      await expect(
        reloaded.dispatch({
          botId: localBot.id,
          targetHostId: 'host-linux',
          projectPath: '/srv/api',
          title: 'Cross host denied',
          prompt: 'Should fail',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })

      await expect(
        reloaded.dispatch({
          botId: localBot.id,
          targetHostId: null,
          projectPath: '/etc',
          title: 'Arbitrary path denied',
          prompt: 'Should fail',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })

      // 4. No grants fails closed even on local registered projects.
      await expect(
        reloaded.dispatch({
          botId: emptySelected.id,
          targetHostId: null,
          projectPath: '/Users/dev/app',
          title: 'Fail closed',
          prompt: 'Should fail',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })

      // 5. Project grants allow only those projects, by platform path rules (Windows CI vs POSIX CS),
      //    and rejects unauthorized hosts/projects/unregistered paths.
      const winSelected = await reloaded.create({
        name: 'Win Bot',
        handle: 'winbot',
        agentId: 'claude-code',
        grants: [
          { kind: 'project', hostId: 'host-win', path: 'C:\\Work\\Model', level: 'write' },
          { kind: 'project', hostId: 'host-linux', path: '/srv/api', level: 'write' },
        ],
      })
      // Windows path normalization matches slashes and casing.
      const winReq = await reloaded.dispatch({
        botId: winSelected.id,
        targetHostId: 'host-win',
        projectPath: 'c:/work/model/',
        title: 'Win task',
        prompt: 'Train',
      })
      expect(winReq.status).toBe('running')
      expect(winReq.projectPath).toBe('C:\\Work\\Model')

      // POSIX path comparison stays case-sensitive.
      await expect(
        reloaded.dispatch({
          botId: winSelected.id,
          targetHostId: 'host-linux',
          projectPath: '/SRV/API',
          title: 'Case mismatch',
          prompt: 'Should fail',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })

      // Non-allowlisted project on an allowlisted host is rejected.
      await expect(
        reloaded.dispatch({
          botId: winSelected.id,
          targetHostId: 'host-linux',
          projectPath: '/srv/secret',
          title: 'Unauthorized project',
          prompt: 'Should fail',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })

      // 6. A computer grant on another computer allows its registered projects, not arbitrary paths.
      const allBot = await reloaded.create({
        name: 'All Bot',
        handle: 'allbot',
        agentId: 'claude-code',
        grants: [{ kind: 'computer', hostId: 'host-linux', level: 'commands' }],
      })
      const remoteOk = await reloaded.dispatch({
        botId: allBot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/secret',
        title: 'All mode remote',
        prompt: 'Check secret',
      })
      expect(remoteOk.status).toBe('running')
      await expect(
        reloaded.dispatch({
          botId: allBot.id,
          targetHostId: 'host-linux',
          projectPath: '/var/log',
          title: 'Unregistered remote path',
          prompt: 'Should fail',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })

      // 7. mainContextPreamble only injects authorized targets for that Bot, and sendMain keeps user text clean.
      const sentBefore = sessions.sent.length
      await reloaded.sendMain({ botId: localBot.id, text: 'Hello local bot' })
      expect(sessions.sent[sentBefore]?.text).toBe('Hello local bot')
      const localPreamble = (await reloaded.mainContextPreamble(localBot.id)) ?? ''
      expect(localPreamble).toContain('/Users/dev/app')
      expect(localPreamble).not.toContain('Linux Build Box')
      expect(localPreamble).not.toContain('/srv/api')

      const sentBeforeSel = sessions.sent.length
      await reloaded.sendMain({ botId: migratedList.id, text: 'Hello selected bot' })
      expect(sessions.sent[sentBeforeSel]?.text).toBe('Hello selected bot')
      const selPreamble = (await reloaded.mainContextPreamble(migratedList.id)) ?? ''
      expect(selPreamble).toContain('/Users/dev/app')
      expect(selPreamble).not.toContain('/Users/dev/other')
      expect(selPreamble).not.toContain('Linux Build Box')

      // 8. A channel message's target never scans unauthorized hosts or falls back outside authorized scope.
      const { channelInbound: inbound } = reloaded as unknown as {
        channelInbound: {
          resolveTarget(
            bot: unknown,
            msg: { scope?: string | null },
          ): Promise<{
            targetHostId: string | null
            projectPath: string
            projectName: string
          } | null>
        }
      }
      // Local bot asked for scope 'org/api' (only on remote Linux host) must NOT resolve to Linux
      // host, nor to another project: unmatched work runs in the Bot's own folder.
      const localExt = await inbound.resolveTarget(await reloaded.get(localBot.id), {
        scope: 'org/api',
      })
      expect(localExt).toBeNull()

      // Selected bot with empty targets must return null (never fall back to local host project).
      const emptyExt = await inbound.resolveTarget(await reloaded.get(emptySelected.id), {
        scope: 'org/app',
      })
      expect(emptyExt).toBeNull()

      // Selected bot with only '/Users/dev/app' must NOT match '/Users/dev/other' or remote '/srv/api'.
      const selExt = await inbound.resolveTarget(migratedList, {
        scope: 'org/other',
      })
      expect(selExt).toBeNull()

      // 9. Revoking a Bot's target authorization after queueing an offline request blocks retryPending.
      remoteTargets[0]!.online = false
      const offlinePending = await reloaded.dispatch({
        botId: winSelected.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/api',
        title: 'Offline task',
        prompt: 'Wait for host',
      })
      expect(offlinePending.status).toBe('waiting_host')
      // Revoke remote host access by dropping its grants.
      await reloaded.update(winSelected.id, { grants: [] })
      remoteTargets[0]!.online = true
      await expect(reloaded.retryPending(offlinePending.id)).rejects.toMatchObject({
        code: 'forbidden',
      })
    } finally {
      await reloaded.dispose()
    }
  })

  it("lists, reads, cleans and reveals a Bot's workspace, refusing traversal and links out of it", async () => {
    const bot = await manager.create({
      name: '文件管家',
      handle: 'filer',
      agentId: 'claude-code',
    })
    const workspaceRoot = path.join(tmpDir, 'bots', bot.id, 'workspace')
    const outsideDir = path.join(tmpDir, 'outside-project')
    await mkdir(path.join(workspaceRoot, 'inbox', 'sub'), { recursive: true })
    await mkdir(outsideDir, { recursive: true })
    await writeFile(path.join(workspaceRoot, 'notes.md'), '# 周报草稿\n\n第一段', 'utf8')
    await writeFile(path.join(workspaceRoot, 'inbox', 'todo.txt'), 'task-1\ntask-2', 'utf8')
    await writeFile(path.join(workspaceRoot, 'inbox', 'sub', 'deep.txt'), '12345', 'utf8')
    await writeFile(path.join(workspaceRoot, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await writeFile(path.join(workspaceRoot, 'nul.dat'), Buffer.from([0x61, 0x00, 0x62]))
    await writeFile(
      path.join(workspaceRoot, 'large.log'),
      'x'.repeat(BOT_WORKSPACE_READ_MAX_BYTES + 256),
      'utf8',
    )
    await writeFile(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8')
    // Links to a file and a folder outside the workspace.
    await symlink(path.join(outsideDir, 'secret.txt'), path.join(workspaceRoot, 'escape-file.txt'))
    await symlink(outsideDir, path.join(workspaceRoot, 'escape-dir'))

    // 1. workspaceList: folders first, links out left out, every byte counted.
    const rootList = await manager.listWorkspace(bot.id)
    expect(rootList.botId).toBe(bot.id)
    const canonicalWorkspace = await realpath(path.join(tmpDir, 'bots', bot.id, 'workspace'))
    expect(rootList.displayPath).toBe(canonicalWorkspace)
    expect(await manager.isWorkspaceDir(canonicalWorkspace)).toBe(true)
    expect(await manager.isWorkspaceDir(await realpath(path.join(tmpDir, 'bots', bot.id)))).toBe(
      false,
    )
    expect(await manager.isWorkspaceDir(await realpath(outsideDir))).toBe(false)
    expect(rootList.currentPath).toBe('')
    // The space's notes and temporary parts exist from the start, empty.
    expect(rootList.entries.map((e) => `${e.kind}:${e.name}`)).toEqual([
      'folder:inbox',
      'folder:notes',
      'folder:tmp',
      'file:large.log',
      'file:notes.md',
      'file:nul.dat',
      'file:photo.png',
    ])
    expect(rootList.entries[0]?.itemCount).toBe(2)
    expect(rootList.entries[0]?.size).toBe(0)
    expect(rootList.totalBytes).toBeGreaterThan(BOT_WORKSPACE_READ_MAX_BYTES)

    // A subfolder.
    const subList = await manager.listWorkspace(bot.id, 'inbox')
    expect(subList.currentPath).toBe('inbox')
    expect(subList.entries.map((e) => `${e.kind}:${e.path}`)).toEqual([
      'folder:inbox/sub',
      'file:inbox/todo.txt',
    ])

    // 2. workspaceRead: UTF-8 text, truncation past 512 KB, a binary extension and a NUL byte.
    const note = await manager.readWorkspaceFile(bot.id, 'notes.md')
    expect(note).toMatchObject({
      path: 'notes.md',
      content: '# 周报草稿\n\n第一段',
      truncated: false,
      binary: false,
    })
    const large = await manager.readWorkspaceFile(bot.id, 'large.log')
    expect(large.truncated).toBe(true)
    expect(large.binary).toBe(false)
    expect(Buffer.byteLength(large.content, 'utf8')).toBe(BOT_WORKSPACE_READ_MAX_BYTES)
    expect(large.size).toBe(BOT_WORKSPACE_READ_MAX_BYTES + 256)

    const png = await manager.readWorkspaceFile(bot.id, 'photo.png')
    expect(png).toMatchObject({ path: 'photo.png', content: '', binary: true, truncated: false })

    const nul = await manager.readWorkspaceFile(bot.id, 'nul.dat')
    expect(nul).toMatchObject({ path: 'nul.dat', content: '', binary: true, truncated: false })

    // 3. Traversal and links out of the workspace are refused.
    await expect(manager.listWorkspace(bot.id, '..')).rejects.toThrow(/workspace|"\.\."/i)
    await expect(manager.readWorkspaceFile(bot.id, '../bot.json')).rejects.toThrow(
      /workspace|"\.\."/i,
    )
    await expect(manager.readWorkspaceFile(bot.id, '/etc/passwd')).rejects.toThrow(/relative/i)
    await expect(manager.readWorkspaceFile(bot.id, 'escape-file.txt')).rejects.toThrow(/symlink/i)
    await expect(manager.listWorkspace(bot.id, 'escape-dir')).rejects.toThrow(/symlink/i)
    await expect(manager.cleanWorkspace(bot.id, 'escape-dir/secret.txt')).rejects.toThrow(
      /symlink/i,
    )
    expect(await readFile(path.join(outsideDir, 'secret.txt'), 'utf8')).toBe('TOP_SECRET')

    // 4. workspaceReveal: folders and files told apart; { ok: false } without a callback or for remote callers.
    expect(await manager.revealWorkspace(bot.id)).toEqual({ ok: true })
    expect(revealed.at(-1)?.isDirectory).toBe(true)
    expect(await manager.revealWorkspace(bot.id, 'notes.md')).toEqual({ ok: true })
    expect(revealed.at(-1)?.isDirectory).toBe(false)
    expect(revealed.at(-1)?.targetPath).toMatch(/notes\.md$/)

    const beforeRemoteCount = revealed.length
    expect(await manager.revealWorkspace(bot.id, 'notes.md', { remote: true })).toEqual({
      ok: false,
    })
    expect(revealed).toHaveLength(beforeRemoteCount)
    await expect(manager.revealWorkspace(bot.id, '../bot.json', { remote: true })).rejects.toThrow(
      /workspace|"\.\."/i,
    )

    const headlessManager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'Headless',
      settings: () => settings,
      projects: () => [],
      agents: () => [],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
    })
    try {
      expect(await headlessManager.revealWorkspace(bot.id)).toEqual({ ok: false })
    } finally {
      await headlessManager.dispose()
    }

    // 4b. workspaceRead media grants (local) vs mediaFile descriptors (paired remote device).
    const { MediaService } = await import('../media')
    const grantedRecords: { token: string; path: string; mimeType: string }[] = []
    const mediaService = new MediaService({
      platform: 'darwin',
      homeDir: tmpDir,
      names: async () => false,
      grant: (record) => grantedRecords.push(record),
    })
    const validPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x03,
    ])
    const validSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>'
    const validPdf = '%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n'
    await writeFile(path.join(workspaceRoot, 'inbox', 'real.png'), validPng)
    await writeFile(path.join(workspaceRoot, 'notes', 'diagram.svg'), validSvg, 'utf8')
    await writeFile(path.join(workspaceRoot, 'notes', 'report.pdf'), validPdf, 'latin1')

    const mediaManager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MediaHost',
      settings: () => settings,
      projects: () => [],
      agents: () => [],
      sessions: sessions.bridge,
      media: (real, info) => mediaService.grantFile(real, info, null, true),
      describeMedia: (real, info) => mediaService.describe(real, info, true),
      emit: () => {},
      log: () => {},
    })
    try {
      const localPng = await mediaManager.readWorkspaceFile(bot.id, 'inbox/real.png', false)
      expect(localPng).toMatchObject({
        path: 'inbox/real.png',
        content: '',
        binary: true,
        truncated: false,
        workspacePath: canonicalWorkspace,
        media: {
          kind: 'image',
          mimeType: 'image/png',
          width: 2,
          height: 3,
          size: validPng.length,
        },
      })
      expect('media' in localPng && localPng.media?.url).toMatch(
        /^kettu-media:\/\/[a-z2-7]{26}\/real\.png\?v=\d+$/,
      )
      expect(grantedRecords).toHaveLength(1)

      const localSvg = await mediaManager.readWorkspaceFile(bot.id, 'notes/diagram.svg', false)
      expect(localSvg).toMatchObject({
        path: 'notes/diagram.svg',
        binary: true,
        workspacePath: canonicalWorkspace,
        media: { kind: 'image', mimeType: 'image/svg+xml' },
      })

      const localPdf = await mediaManager.readWorkspaceFile(bot.id, 'notes/report.pdf', false)
      expect(localPdf).toMatchObject({
        path: 'notes/report.pdf',
        binary: true,
        workspacePath: canonicalWorkspace,
        media: { kind: 'document', mimeType: 'application/pdf' },
      })

      // Paired remote device gets `mediaFile` descriptor without registering any local main grant.
      const grantsBeforeRemote = grantedRecords.length
      const remotePng = await mediaManager.readWorkspaceFile(bot.id, 'inbox/real.png', true)
      expect(remotePng).toMatchObject({
        path: 'inbox/real.png',
        content: '',
        binary: true,
        truncated: false,
        workspacePath: canonicalWorkspace,
        mediaFile: {
          name: 'real.png',
          kind: 'image',
          mimeType: 'image/png',
          width: 2,
          height: 3,
        },
      })
      expect('media' in remotePng).toBe(false)
      expect(grantedRecords).toHaveLength(grantsBeforeRemote)

      // Fake 4-byte PNG still falls back to binary without media grant.
      const fakePng = await mediaManager.readWorkspaceFile(bot.id, 'photo.png', false)
      expect(fakePng).toMatchObject({
        path: 'photo.png',
        binary: true,
        workspacePath: canonicalWorkspace,
      })
      expect('media' in fakePng).toBe(false)
    } finally {
      await mediaManager.dispose()
    }

    // 5. workspaceClean: removing a link leaves its target alone; removing a file or emptying the
    // root keeps workspace/ itself.
    expect(await manager.cleanWorkspace(bot.id, 'escape-dir')).toEqual({ removed: 1 })
    expect(await readFile(path.join(outsideDir, 'secret.txt'), 'utf8')).toBe('TOP_SECRET')

    expect(await manager.cleanWorkspace(bot.id, 'notes.md')).toEqual({ removed: 1 })
    const cleanedAll = await manager.cleanWorkspace(bot.id)
    expect(cleanedAll.removed).toBeGreaterThanOrEqual(4)
    expect((await stat(workspaceRoot)).isDirectory()).toBe(true)
    const afterClean = await manager.listWorkspace(bot.id)
    // Only the space's three parts come back, empty.
    expect(afterClean.entries.map((e) => `${e.kind}:${e.name}:${e.itemCount}`)).toEqual([
      'folder:inbox:0',
      'folder:notes:0',
      'folder:tmp:0',
    ])
    expect(afterClean.totalBytes).toBe(0)
  })

  it('signals onRemoteEventsNeeded only while unarchived or active cross-host Bot requests exist', async () => {
    const isolatedDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-remote-flag-'))
    const isolatedSessions = makeFakeSessionBridge()
    const remoteTarget: BotHostTarget = {
      hostId: 'host-remote',
      name: 'Remote Mac',
      platform: 'darwin',
      online: true,
      self: false,
      projects: [{ path: '/remote/repo', name: 'repo' }],
      agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
      load: null,
    }
    const localProjects: Project[] = [
      { path: '/local/repo', name: 'local-repo', missing: false, lastOpenedAt: 1000 },
    ]
    const neededChanges: boolean[] = []
    const localManager = new BotManager({
      userDataPath: isolatedDir,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => settings,
      projects: () => localProjects,
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: isolatedSessions.bridge,
      remote: async (call: BotRemoteCall): Promise<BotRemoteAnswer> => {
        if (call.kind === 'list_targets') return { ok: true, data: [remoteTarget] }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: 'remote-sess-1', branch: 'main' } }
        }
        return { ok: true, data: null }
      },
      onRemoteEventsNeeded: (needed) => neededChanges.push(needed),
      emit: () => {},
      log: () => {},
    })
    let reloaded: BotManager | null = null
    try {
      await localManager.load()
      // Idle with no Bots: never wakes main's remote event forwarding.
      expect(neededChanges).toEqual([])

      const bot = await localManager.create({
        name: 'Ops Bot',
        agentId: 'claude-code',
        grants: [
          { kind: 'project', hostId: null, path: '/local/repo', level: 'commands' },
          { kind: 'project', hostId: 'host-remote', path: '/remote/repo', level: 'commands' },
        ],
      })
      // Local-only work still does not need remote events.
      await localManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/repo',
        title: 'Local task',
        prompt: 'Run local tests',
      })
      expect(neededChanges).toEqual([])

      // Dispatching to a remote host flips needed -> true synchronously before remote completion.
      const remoteReq = await localManager.dispatch({
        botId: bot.id,
        targetHostId: 'host-remote',
        projectPath: '/remote/repo',
        title: 'Remote task',
        prompt: 'Run remote build',
      })
      expect(neededChanges).toEqual([true])

      // Reloading persisted state in a fresh manager immediately reports needed = true.
      await localManager.dispose()
      const reloadedNeeded: boolean[] = []
      reloaded = new BotManager({
        userDataPath: isolatedDir,
        platform: 'darwin',
        hostName: () => 'Local Mac',
        settings: () => settings,
        projects: () => localProjects,
        agents: () => [fakeAgent('claude-code', 'Claude Code')],
        sessions: isolatedSessions.bridge,
        remote: async () => ({ ok: true, data: null }),
        onRemoteEventsNeeded: (needed) => reloadedNeeded.push(needed),
        emit: () => {},
        log: () => {},
      })
      await reloaded.load()
      expect(reloadedNeeded).toEqual([true])

      // Cancelling and archiving the remote request turns remote forwarding back off.
      await reloaded.cancelRequest(remoteReq.id)
      await reloaded.archiveRequest(remoteReq.id)
      expect(reloadedNeeded).toEqual([true, false])
    } finally {
      await localManager.dispose()
      await reloaded?.dispose()
      await rm(isolatedDir, { recursive: true, force: true })
    }
  })

  it('tells work on another computer how to deliver, reads its delivery and sends the answer back', async () => {
    remoteTargets[0]!.online = true
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      roleMarkdown: 'Open a PR into dev.',
      grants: [{ kind: 'computer', hostId: 'host-linux', level: 'commands' }],
    })
    const work = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/api',
      title: 'Fix the API',
      prompt: 'Fix the API',
      agentId: 'codex',
    })
    expect(work.worktree).toBe(true)
    const sent = remoteCalls.find((c) => c.kind === 'dispatch_session')
    expect(sent?.kind === 'dispatch_session' ? sent.context : '').toMatch(
      /report_delivery[\s\S]*Open a PR into dev\./,
    )

    const reported = {
      summary: 'Fixed the retry',
      checks: [{ name: 'Tests', ok: true }],
      checksMs: null,
      rule: null,
      steps: [],
      base: 'dev',
      added: 3,
      removed: 1,
      files: 1,
      reportedAt: 123,
    }
    remoteHook = (call) =>
      call.kind === 'work_delivery' && call.op === 'read'
        ? { ok: true, data: { delivery: reported } }
        : call.kind === 'work_delivery' && call.op === 'clean'
          ? { ok: true, data: { result: call.why === 'merged' ? 'kept' : 'removed' } }
          : undefined
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-linux',
      sessionId: work.sessionId!,
      status: 'ready',
      permissionCount: 0,
      deliveryAt: 123,
    })
    const read = (await manager.workOf(bot.id)).find((w) => w.id === work.id)!
    expect(read.delivery).toMatchObject({ summary: 'Fixed the retry', reportedAt: 123 })
    // Not merged there, so its worktree stays until the user answers.
    await vi.waitFor(() =>
      expect(remoteCalls.some((c) => c.kind === 'work_delivery' && c.op === 'clean')).toBe(true),
    )

    // That computer knows better whether the session works; its refusal leaves the card as it was.
    const answering = remoteHook
    remoteHook = (call) =>
      call.kind === 'work_delivery' && call.op === 'clean'
        ? { ok: true, data: { result: 'kept', refused: 'running' } }
        : undefined
    await expect(manager.deliveryAction(work.id, 'discard')).rejects.toMatchObject({
      why: 'running',
    })
    const refused = (await manager.workOf(bot.id)).find((w) => w.id === work.id)!
    expect(refused.delivery?.choice).toBeUndefined()
    remoteHook = answering
    remoteCalls.splice(
      remoteCalls.findLastIndex((c) => c.kind === 'work_delivery' && c.op === 'clean'),
      1,
    )

    const done = await manager.deliveryAction(work.id, 'discard')
    expect(done.delivery).toMatchObject({ choice: 'discard' })
    expect(done.delivery?.cleanedAt).toBeDefined()
    const deliveryCalls = remoteCalls.filter((c) => c.kind === 'work_delivery')
    expect(
      deliveryCalls.map((c) =>
        c.kind !== 'work_delivery' ? null : c.op === 'clean' ? `clean ${c.why}` : c.op,
      ),
    ).toEqual(['read', 'clean merged', 'clean discarded', 'sync'])
    const sync = deliveryCalls.at(-1)
    expect(sync?.kind === 'work_delivery' && sync.op === 'sync' && sync.delivery.choice).toBe(
      'discard',
    )
  })

  it('syncs the rolled-back delivery state back to a remote host when deliveryAction send fails (#7695)', async () => {
    remoteTargets[0]!.online = true
    const bot = await manager.create({
      name: 'Rollback Dev',
      handle: 'rollback-dev',
      agentId: 'claude-code',
      grants: [{ kind: 'computer', hostId: 'host-linux', level: 'commands' }],
    })
    const work = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/api',
      title: 'Fix rollback sync',
      prompt: 'Fix rollback sync',
      agentId: 'codex',
    })

    const reported = {
      summary: 'Fixed the retry',
      checks: [{ name: 'Tests', ok: true }],
      checksMs: 1200,
      rule: null,
      steps: [],
      base: 'dev',
      added: 4,
      removed: 1,
      files: 1,
      reportedAt: 456,
    }
    let failSend = true
    let failRollbackSync = false
    let sendGate: Promise<void> | null = null
    let releaseSendGate: (() => void) | null = null
    let syncCount = 0

    remoteHook = async (call) => {
      if (call.kind === 'work_delivery' && call.op === 'read') {
        return { ok: true, data: { delivery: reported } }
      }
      if (call.kind === 'work_delivery' && call.op === 'clean') {
        return { ok: true, data: { result: call.why === 'merged' ? 'kept' : 'removed' } }
      }
      if (call.kind === 'work_delivery' && call.op === 'sync') {
        syncCount += 1
        if (failRollbackSync && syncCount % 2 === 0) {
          throw new Error('Rollback sync unreachable')
        }
        return { ok: true, data: {} }
      }
      if (call.kind === 'send_session') {
        if (sendGate) await sendGate
        if (failSend) {
          return { ok: false, code: 'failed', message: 'Remote session send timeout' }
        }
        return { ok: true, data: { delivered: 'queued' } }
      }
      return undefined
    }

    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-linux',
      sessionId: work.sessionId!,
      status: 'ready',
      permissionCount: 0,
      deliveryAt: 456,
    })
    await vi.waitFor(() =>
      expect(remoteCalls.some((c) => c.kind === 'work_delivery' && c.op === 'clean')).toBe(true),
    )

    const syncCalls = () =>
      remoteCalls.filter(
        (c): c is Extract<BotRemoteCall, { kind: 'work_delivery'; op: 'sync' }> =>
          c.kind === 'work_delivery' && c.op === 'sync',
      )

    // 1. Failed `merge` rolls back local state and syncs the cleared `choice` back to remote.
    remoteCalls.length = 0
    syncCount = 0
    await expect(manager.deliveryAction(work.id, 'merge')).rejects.toThrow(
      /Remote session send timeout/,
    )
    const afterMergeFail = (await manager.workOf(bot.id)).find((w) => w.id === work.id)!
    expect(afterMergeFail.delivery?.choice).toBeUndefined()
    expect(afterMergeFail.delivery?.steps).toEqual([])
    expect(botDeliveryWaits(afterMergeFail.delivery)).toBe(true)
    expect(syncCalls().map((c) => c.delivery.choice)).toEqual(['merge', undefined])

    // 2. Failed `push_pr` rolls back local state and syncs the cleared `choice` back to remote.
    remoteCalls.length = 0
    syncCount = 0
    await expect(manager.deliveryAction(work.id, 'push_pr')).rejects.toThrow(
      /Remote session send timeout/,
    )
    const afterPrFail = (await manager.workOf(bot.id)).find((w) => w.id === work.id)!
    expect(afterPrFail.delivery?.choice).toBeUndefined()
    expect(syncCalls().map((c) => c.delivery.choice)).toEqual(['push_pr', undefined])

    // 3. Failed `hold` rolls back local state and syncs cleared `held` back to remote.
    remoteCalls.length = 0
    syncCount = 0
    await expect(manager.deliveryAction(work.id, 'hold')).rejects.toThrow(
      /Remote session send timeout/,
    )
    const afterHoldFail = (await manager.workOf(bot.id)).find((w) => w.id === work.id)!
    expect(afterHoldFail.delivery?.held).toBeUndefined()
    expect(syncCalls().map((c) => c.delivery.held)).toEqual([true, undefined])

    // 4. Succeeded `hold`, followed by failed `continue`, restores `held: true` locally and remotely.
    failSend = false
    const held = await manager.deliveryAction(work.id, 'hold')
    expect(held.delivery?.held).toBe(true)

    failSend = true
    remoteCalls.length = 0
    syncCount = 0
    await expect(manager.deliveryAction(work.id, 'continue')).rejects.toThrow(
      /Remote session send timeout/,
    )
    const afterContinueFail = (await manager.workOf(bot.id)).find((w) => w.id === work.id)!
    expect(afterContinueFail.delivery?.held).toBe(true)
    expect(syncCalls().map((c) => c.delivery.held)).toEqual([undefined, true])

    // 5. A failing rollback sync must not mask the original sendToWorkSession error.
    failRollbackSync = true
    remoteCalls.length = 0
    syncCount = 0
    await expect(manager.deliveryAction(work.id, 'continue')).rejects.toThrow(
      /Remote session send timeout/,
    )
    const afterRollbackSyncErr = (await manager.workOf(bot.id)).find((w) => w.id === work.id)!
    expect(afterRollbackSyncErr.delivery?.held).toBe(true)
    expect(syncCalls()).toHaveLength(2)
    failRollbackSync = false

    // 6. While an answer is on its way to the session, a `discard` is refused here, without asking
    //    that computer, which may be too old to check; the failed send leaves the card as it was.
    sendGate = new Promise<void>((resolve) => {
      releaseSendGate = resolve
    })
    remoteCalls.length = 0
    syncCount = 0
    const pendingContinue = manager.deliveryAction(work.id, 'continue')
    await vi.waitFor(() => expect(remoteCalls.some((c) => c.kind === 'send_session')).toBe(true))
    await expect(manager.deliveryAction(work.id, 'discard')).rejects.toMatchObject({
      why: 'running',
    })
    expect(remoteCalls.some((c) => c.kind === 'work_delivery' && c.op === 'clean')).toBe(false)
    releaseSendGate!()
    await expect(pendingContinue).rejects.toThrow(/Remote session send timeout/)
    const finalWork = (await manager.workOf(bot.id)).find((w) => w.id === work.id)!
    expect(finalWork.delivery?.choice).toBeUndefined()
    expect(finalWork.delivery?.held).toBe(true)
    expect(syncCalls().map((c) => c.delivery.choice)).toEqual([undefined, undefined])
  })

  it('settles direct-reply handoffs on first main turn and cleans up persisted tracking (#3214)', async () => {
    const bot = await manager.create({
      name: 'Direct Bot',
      handle: 'direct',
      agentId: 'claude-code',
    })
    const { botSessionId, entryId } = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'user-sess-direct',
      text: 'Explain how retry backoff works',
    })
    sessions.repliesBySession.set(botSessionId, 'Exponential backoff starts at 1s and caps at 30s.')
    await manager.onLocalSessionUpdate({
      sessionId: botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    const card = sessions.handoffs.find((h) => h.entryId === entryId)
    expect(card).toMatchObject({
      sessionId: 'user-sess-direct',
      status: 'completed',
      summary: 'Exponential backoff starts at 1s and caps at 30s.',
    })
    expect(card?.dispatches).toBeUndefined()

    const persisted = JSON.parse(
      await readFile(path.join(tmpDir, 'state', 'bots-handoffs.json'), 'utf8'),
    ) as { handoffs: unknown[] }
    expect(persisted.handoffs).toEqual([])
  })

  it('forwards image and long pasted-text attachments on @Bot handoff including attachment-only sends (#7716)', async () => {
    const bot = await manager.create({
      name: 'Media Bot',
      handle: 'media',
      agentId: 'claude-code',
    })

    // Empty text with no content must fail before creating a main session or handoff card.
    await expect(
      manager.handoff({
        byUser: true,
        botId: bot.id,
        sessionId: 'user-sess-empty',
        text: '   ',
      }),
    ).rejects.toThrow()
    expect(sessions.createdMainTitles).toHaveLength(0)
    expect(sessions.handoffs).toHaveLength(0)

    const imageAttachment = {
      id: 'att-ho-img-1',
      type: 'image' as const,
      name: 'Image 1',
      uri: null,
      mimeType: 'image/png',
      size: 2048,
      sent: null,
      thumb: 'data:image/webp;base64,AAAA',
      blob: null,
    }
    const pastedTextAttachment = {
      id: 'att-ho-text-1',
      type: 'text' as const,
      name: 'Pasted text 1',
      uri: null,
      mimeType: 'text/plain',
      size: 6000,
      sent: null,
      thumb: 'first line...',
      blob: null,
    }

    // Image-only handoff (empty text) succeeds, derives title from attachment name, and forwards the image ref.
    const imageOnly = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'user-sess-img',
      text: '',
      content: [{ type: 'ref', ref: { kind: 'attachment', attachment: imageAttachment } }],
    })
    expect(sessions.createdMainTitles.at(-1)).toEqual({
      sessionId: imageOnly.botSessionId,
      title: 'Image 1',
    })
    expect(sessions.bridge.addHandoffEntry).toHaveBeenLastCalledWith(
      'user-sess-img',
      expect.objectContaining({
        botId: bot.id,
        botSessionId: imageOnly.botSessionId,
        title: 'Image 1',
        prompt: 'Image 1',
      }),
    )
    const firstSent = vi.mocked(sessions.bridge.sendMessage).mock.calls.at(-1)
    expect(firstSent?.[0]).toBe(imageOnly.botSessionId)
    expect(firstSent?.[1]).toEqual([
      expect.objectContaining({
        type: 'text',
        text: expect.stringContaining('[From session user-sess-img]\nAttached: Image 1'),
      }),
      { type: 'ref', ref: { kind: 'attachment', attachment: imageAttachment } },
    ])

    // Text exceeding 4096 chars + image + pasted text preserves full text and all attachment refs.
    const longPrompt = `${'Analyze this stack trace. '.repeat(200)}END_MARKER`
    const combined = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'user-sess-combo',
      text: longPrompt.slice(0, 4096),
      content: [
        { type: 'text', text: longPrompt },
        { type: 'ref', ref: { kind: 'attachment', attachment: imageAttachment } },
        { type: 'ref', ref: { kind: 'attachment', attachment: pastedTextAttachment } },
      ],
      contextSummary: 'Crash investigation',
    })
    const comboSent = vi.mocked(sessions.bridge.sendMessage).mock.calls.at(-1)
    expect(comboSent?.[0]).toBe(combined.botSessionId)
    expect(comboSent?.[1]).toEqual([
      expect.objectContaining({
        type: 'text',
        text: expect.stringContaining('END_MARKER'),
      }),
      { type: 'ref', ref: { kind: 'attachment', attachment: imageAttachment } },
      { type: 'ref', ref: { kind: 'attachment', attachment: pastedTextAttachment } },
    ])
    const comboAddCall = vi.mocked(sessions.bridge.addHandoffEntry).mock.calls.at(-1)
    expect(comboAddCall?.[0]).toBe('user-sess-combo')
    expect(comboAddCall?.[1].prompt.length).toBeLessThanOrEqual(4096)
  })

  it('keeps handoff in progress when main dispatches a work session and settles with the final conclusion (#3214)', async () => {
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
    })
    const { botSessionId, entryId } = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'user-sess-1',
      text: 'Fix flaky auth tests in app',
    })

    // Main turn dispatches a work request and replies with an interim acknowledgment.
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fix flaky auth tests',
      prompt: 'Investigate and fix flaky auth tests',
      source: { kind: 'main', sessionId: botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(botSessionId, 'Dispatched a work session to fix the tests.')
    await manager.onLocalSessionUpdate({
      sessionId: botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    // Handoff must NOT prematurely complete with the "Dispatched..." acknowledgment.
    const midCard = sessions.handoffs.find((h) => h.entryId === entryId)
    expect(midCard?.status).toBe('sent')
    expect(midCard?.summary).toBeNull()
    expect(midCard?.dispatches).toEqual([
      expect.objectContaining({
        requestId: req.id,
        title: 'Fix flaky auth tests',
        status: 'running',
        sessionId: req.sessionId,
      }),
    ])

    // Work session completes and triggers the coalesced main report.
    const sentBeforeReport = sessions.sent.length
    sessions.repliesBySession.set(
      req.sessionId!,
      'Fixed race in token refresh lock; all 42 auth tests now pass.',
    )
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeReport))

    // Main summarizes the real work outcome on its follow-up report turn.
    sessions.repliesBySession.set(
      botSessionId,
      'Final conclusion: removed the token refresh race condition and verified all 42 auth tests pass.',
    )
    await manager.onLocalSessionUpdate({
      sessionId: botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    const finalCard = sessions.handoffs.find((h) => h.entryId === entryId)
    expect(finalCard).toMatchObject({
      sessionId: 'user-sess-1',
      status: 'completed',
      summary:
        'Final conclusion: removed the token refresh race condition and verified all 42 auth tests pass.',
    })
    expect(finalCard?.dispatches?.[0]?.status).toBe('delivered')
  })

  it('has the chat a hand-off was sent to answer it after another becomes the default (#10217)', async () => {
    const bot = await manager.create({ name: 'Ops Bot', handle: 'ops', agentId: 'claude-code' })
    const { botSessionId, entryId } = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'user-sess-1',
      text: 'Check the build',
    })
    const { chatId } = await manager.newChat(bot.id)
    await manager.setDefaultChat(bot.id, chatId)
    const fresh = await manager.sendMain({ botId: bot.id, text: 'Something else' })
    expect(fresh.sessionId).not.toBe(botSessionId)
    expect(manager.isMainServingHandoff(botSessionId)).toBe(true)
    expect(manager.isMainServingHandoff(fresh.sessionId)).toBe(false)

    const card = () => sessions.handoffs.find((item) => item.entryId === entryId)
    const endTurn = async (sessionId: string, reply: string): Promise<void> => {
      sessions.repliesBySession.set(sessionId, reply)
      for (const status of ['running', 'ready']) {
        await manager.onLocalSessionUpdate({ sessionId, status, permissionCount: 0 })
      }
    }
    await endTurn(fresh.sessionId, 'Answer of the new chat')
    expect(card()).toMatchObject({ status: 'sent', summary: null })
    await endTurn(botSessionId, 'Answer of the old chat')
    expect(card()).toMatchObject({ status: 'completed', summary: 'Answer of the old chat' })
    expect(manager.isMainServingHandoff(botSessionId)).toBe(false)
  })

  it('waits for all dispatched requests in a multi-dispatch handoff before settling (#3214)', async () => {
    const bot = await manager.create({
      name: 'Release Bot',
      handle: 'relmulti',
      agentId: 'claude-code',
      limits: { maxConcurrent: 3, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 10 },
    })
    const { botSessionId, entryId } = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'user-sess-multi',
      text: 'Update API and CLI docs',
    })

    const r1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Update API',
      prompt: 'Update API',
      source: { kind: 'main', sessionId: botSessionId, hostId: null },
    })
    const r2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Update CLI docs',
      prompt: 'Update CLI docs',
      source: { kind: 'main', sessionId: botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(botSessionId, 'Dispatched two parallel tasks.')
    await manager.onLocalSessionUpdate({
      sessionId: botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    expect(sessions.handoffs.find((h) => h.entryId === entryId)?.status).toBe('sent')
    expect(sessions.handoffs.find((h) => h.entryId === entryId)?.dispatches).toHaveLength(2)

    // First task finishes and wakes main while second task is still running.
    const sentBeforeR1 = sessions.sent.length
    sessions.repliesBySession.set(r1.sessionId!, 'API endpoints updated.')
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeR1))
    sessions.repliesBySession.set(botSessionId, 'API is done; still waiting on CLI docs.')
    await manager.onLocalSessionUpdate({
      sessionId: botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    // Handoff must stay in progress until r2 also finishes.
    const partialCard = sessions.handoffs.find((h) => h.entryId === entryId)
    expect(partialCard?.status).toBe('sent')
    expect(partialCard?.summary).toBeNull()
    expect(partialCard?.dispatches?.map((d) => d.status)).toEqual(['delivered', 'running'])

    // Second task finishes -> main summarizes both -> handoff completes.
    const sentBeforeR2 = sessions.sent.length
    sessions.repliesBySession.set(r2.sessionId!, 'CLI docs updated.')
    await manager.onLocalSessionUpdate({
      sessionId: r2.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeR2))
    sessions.repliesBySession.set(botSessionId, 'Both API and CLI docs are now updated.')
    await manager.onLocalSessionUpdate({
      sessionId: botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    const doneCard = sessions.handoffs.find((h) => h.entryId === entryId)
    expect(doneCard?.status).toBe('completed')
    expect(doneCard?.summary).toBe('Both API and CLI docs are now updated.')
    expect(doneCard?.dispatches?.map((d) => d.status)).toEqual(['delivered', 'delivered'])
  })

  it('marks handoffs as failed when all dispatched work fails or is cancelled (#3214)', async () => {
    const bot = await manager.create({
      name: 'Fail Bot',
      handle: 'failbot',
      agentId: 'claude-code',
    })

    // Case 1: dispatched work session fails.
    const hFail = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'user-sess-fail',
      text: 'Run broken migration',
    })
    const reqFail = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Run migration',
      prompt: 'Run migration',
      source: { kind: 'main', sessionId: hFail.botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(hFail.botSessionId, 'Dispatched migration task.')
    await manager.onLocalSessionUpdate({
      sessionId: hFail.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })
    expect(sessions.handoffs.find((h) => h.entryId === hFail.entryId)?.status).toBe('sent')

    const sentBeforeFailReport = sessions.sent.length
    await manager.onLocalSessionUpdate({
      sessionId: reqFail.sessionId!,
      status: 'failed',
      permissionCount: 0,
      error: 'Database migration failed with exit code 1',
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeFailReport))
    sessions.repliesBySession.set(
      hFail.botSessionId,
      'Migration could not complete: Database migration failed with exit code 1.',
    )
    await manager.onLocalSessionUpdate({
      sessionId: hFail.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    const failCard = sessions.handoffs.find((h) => h.entryId === hFail.entryId)
    expect(failCard?.status).toBe('failed')
    expect(failCard?.summary).toContain('Database migration failed with exit code 1')

    // Case 2: dispatched work session is cancelled by user (no main report scheduled).
    const hCancel = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'user-sess-cancel',
      text: 'Long running refactor',
    })
    const reqCancel = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Refactor core',
      prompt: 'Refactor core',
      source: { kind: 'main', sessionId: hCancel.botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(hCancel.botSessionId, 'Dispatched refactor.')
    await manager.onLocalSessionUpdate({
      sessionId: hCancel.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    await manager.cancelRequest(reqCancel.id)
    const cancelCard = sessions.handoffs.find((h) => h.entryId === hCancel.entryId)
    expect(cancelCard?.status).toBe('failed')
    expect(cancelCard?.summary).toContain('cancelled')
    expect(cancelCard?.dispatches?.[0]?.status).toBe('cancelled')
  })

  it('tracks concurrent handoffs to the same Bot independently without overwriting or cross-leaking (#3214)', async () => {
    const bot = await manager.create({
      name: 'Shared Bot',
      handle: 'shared',
      agentId: 'claude-code',
      limits: { maxConcurrent: 4, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 10 },
    })

    // Case 1: H1 (dispatches R1) and H2 (direct reply) arrive back-to-back while main is busy.
    const h1 = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'sess-alpha',
      text: 'Deploy staging',
    })
    const h2 = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'sess-beta',
      text: 'What is our Node version?',
    })

    // Turn 1 handles H1 and dispatches R1.
    const r1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Deploy staging',
      prompt: 'Deploy staging',
      source: { kind: 'main', sessionId: h1.botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(h1.botSessionId, 'Dispatched staging deployment.')
    await manager.onLocalSessionUpdate({
      sessionId: h1.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    expect(sessions.handoffs.find((h) => h.entryId === h1.entryId)?.status).toBe('sent')
    expect(sessions.handoffs.find((h) => h.entryId === h2.entryId)?.status).toBe('sent')

    // Turn 2 handles H2 directly without dispatching.
    sessions.repliesBySession.set(h1.botSessionId, 'We run Node 22.13.')
    await manager.onLocalSessionUpdate({
      sessionId: h1.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    expect(sessions.handoffs.find((h) => h.entryId === h2.entryId)).toMatchObject({
      sessionId: 'sess-beta',
      status: 'completed',
      summary: 'We run Node 22.13.',
    })
    expect(sessions.handoffs.find((h) => h.entryId === h1.entryId)?.status).toBe('sent')

    // Now R1 finishes and settles H1 in sess-alpha.
    const sentBeforeR1Report = sessions.sent.length
    sessions.repliesBySession.set(r1.sessionId!, 'Staging deployed at commit abc1234.')
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeR1Report), {
      timeout: 10_000,
    })
    sessions.repliesBySession.set(h1.botSessionId, 'Staging deployment succeeded (abc1234).')
    await manager.onLocalSessionUpdate({
      sessionId: h1.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    expect(sessions.handoffs.find((h) => h.entryId === h1.entryId)).toMatchObject({
      sessionId: 'sess-alpha',
      status: 'completed',
      summary: 'Staging deployment succeeded (abc1234).',
    })

    // Case 2: two concurrent dispatched handoffs whose work finishes in the same debounce window
    // settle independently from their own work requests without leaking summaries across sessions.
    const batchDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-batch-'))
    const batchSessions = makeFakeSessionBridge()
    const batchProjects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ]
    const batchManager = new BotManager({
      userDataPath: batchDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => batchProjects,
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: batchSessions.bridge,
      emit: () => {},
      log: () => {},
      reportDebounceMs: 120,
    })
    try {
      await batchManager.load()
      const batchBot = await batchManager.create({
        name: 'Batch Bot',
        handle: 'batchbot',
        agentId: 'claude-code',
        limits: { maxConcurrent: 4, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 10 },
      })
      const hA = await batchManager.handoff({
        byUser: true,
        botId: batchBot.id,
        sessionId: 'sess-concurrent-a',
        text: 'Audit billing',
      })
      const hB = await batchManager.handoff({
        byUser: true,
        botId: batchBot.id,
        sessionId: 'sess-concurrent-b',
        text: 'Audit search',
      })
      const reqA = await batchManager.dispatch({
        botId: batchBot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Audit billing',
        prompt: 'Audit billing',
        source: { kind: 'main', sessionId: hA.botSessionId, hostId: null },
      })
      batchSessions.repliesBySession.set(hA.botSessionId, 'Dispatched billing audit.')
      await batchManager.onLocalSessionUpdate({
        sessionId: hA.botSessionId,
        status: 'ready',
        permissionCount: 0,
      })

      const reqB = await batchManager.dispatch({
        botId: batchBot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Audit search',
        prompt: 'Audit search',
        source: { kind: 'main', sessionId: hB.botSessionId, hostId: null },
      })
      batchSessions.repliesBySession.set(hB.botSessionId, 'Dispatched search audit.')
      await batchManager.onLocalSessionUpdate({
        sessionId: hB.botSessionId,
        status: 'ready',
        permissionCount: 0,
      })

      const sentBeforeBatchReport = batchSessions.sent.length
      batchSessions.repliesBySession.set(reqA.sessionId!, 'Billing audit clean: zero leaks.')
      batchSessions.repliesBySession.set(reqB.sessionId!, 'Search index rebuilt cleanly.')
      await Promise.all([
        batchManager.onLocalSessionUpdate({
          sessionId: reqA.sessionId!,
          status: 'ready',
          permissionCount: 0,
        }),
        batchManager.onLocalSessionUpdate({
          sessionId: reqB.sessionId!,
          status: 'ready',
          permissionCount: 0,
        }),
      ])
      await vi.waitFor(
        () => expect(batchSessions.sent.length).toBeGreaterThan(sentBeforeBatchReport),
        { timeout: 10_000 },
      )

      expect(batchSessions.handoffs.find((h) => h.entryId === hA.entryId)).toMatchObject({
        sessionId: 'sess-concurrent-a',
        status: 'completed',
        summary: 'Billing audit clean: zero leaks.',
      })
      expect(batchSessions.handoffs.find((h) => h.entryId === hB.entryId)).toMatchObject({
        sessionId: 'sess-concurrent-b',
        status: 'completed',
        summary: 'Search index rebuilt cleanly.',
      })
    } finally {
      await batchManager.dispose()
      await rm(batchDir, { recursive: true, force: true })
    }
  })

  it('handles follow-up dispatch during summary turn and skips busy non-handoff turns (#3214)', async () => {
    const bot = await manager.create({
      name: 'Iterative Bot',
      handle: 'iter',
      agentId: 'claude-code',
    })
    const mainSessionId = await manager.ensureMainSession(bot.id)

    // Main is busy with an unrelated user turn when handoff arrives.
    sessions.runningSessions.add(mainSessionId)
    const { entryId } = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'sess-busy-main',
      text: 'Fix build and verify',
    })
    sessions.runningSessions.delete(mainSessionId)

    // Unrelated user turn finishes first: must NOT settle the queued handoff.
    sessions.repliesBySession.set(mainSessionId, 'Unrelated chat reply.')
    await manager.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
    })
    expect(sessions.handoffs.find((h) => h.entryId === entryId)?.status).toBe('sent')

    // Now handoff initial turn runs and dispatches r1.
    const r1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fix build',
      prompt: 'Fix build',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    sessions.repliesBySession.set(mainSessionId, 'Dispatched build fix.')
    await manager.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    // r1 completes, wakes main summary turn, and main dispatches a follow-up verification r2.
    const sentBeforeFollowUpReport = sessions.sent.length
    sessions.repliesBySession.set(r1.sessionId!, 'Build fixed.')
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeFollowUpReport))

    const r2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Verify build',
      prompt: 'Run smoke tests',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    sessions.repliesBySession.set(mainSessionId, 'Dispatched follow-up verification.')
    await manager.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
    })
    expect(sessions.handoffs.find((h) => h.entryId === entryId)?.status).toBe('sent')
    expect(sessions.handoffs.find((h) => h.entryId === entryId)?.dispatches).toHaveLength(2)

    // r2 completes -> main gives final summary -> handoff settles.
    const sentBeforeFinalReport = sessions.sent.length
    sessions.repliesBySession.set(r2.sessionId!, 'Smoke tests passed.')
    await manager.onLocalSessionUpdate({
      sessionId: r2.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeFinalReport))
    sessions.repliesBySession.set(mainSessionId, 'Build fixed and smoke tests passed.')
    await manager.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    expect(sessions.handoffs.find((h) => h.entryId === entryId)).toMatchObject({
      status: 'completed',
      summary: 'Build fixed and smoke tests passed.',
    })
  })

  it('recovers persisted handoffs across host restart and tolerates deleted source sessions (#3214)', async () => {
    const bot = await manager.create({
      name: 'Persistent Bot',
      handle: 'persist',
      agentId: 'claude-code',
      limits: { maxConcurrent: 4, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 10 },
    })

    // H1 stays active across restart (work session finishes after restart).
    const h1 = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'sess-restart-live',
      text: 'Run nightly benchmark',
    })
    const r1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Run benchmark',
      prompt: 'Run benchmark',
      source: { kind: 'main', sessionId: h1.botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(h1.botSessionId, 'Dispatched benchmark.')
    await manager.onLocalSessionUpdate({
      sessionId: h1.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    // H2 points to a source session whose update throws (simulating a deleted source session).
    const h2 = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'sess-deleted',
      text: 'Inspect logs',
    })
    const r2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Inspect logs',
      prompt: 'Inspect logs',
      source: { kind: 'main', sessionId: h2.botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(h2.botSessionId, 'Dispatched log inspection.')
    await manager.onLocalSessionUpdate({
      sessionId: h2.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    // Simulate host restart before r1 or r2 finishes.
    await manager.dispose()
    sessions.handoffUpdateErrors.add('sess-deleted')

    const projects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ]
    const agents: AgentStatus[] = [fakeAgent('claude-code', 'Claude Code', true)]
    const restarted = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => agents,
      sessions: sessions.bridge,
      emit: (event) => events.push(event),
      log: () => {},
      reportDebounceMs: 10,
    })
    try {
      await restarted.load()

      // H2 finishes first: source session error is swallowed cleanly and does not block H1.
      const sentBeforeH2Report = sessions.sent.length
      sessions.repliesBySession.set(r2.sessionId!, 'No critical errors in logs.')
      await restarted.onLocalSessionUpdate({
        sessionId: r2.sessionId!,
        status: 'ready',
        permissionCount: 0,
      })
      await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeH2Report))
      sessions.repliesBySession.set(h2.botSessionId, 'Log inspection found no issues.')
      await restarted.onLocalSessionUpdate({
        sessionId: h2.botSessionId,
        status: 'ready',
        permissionCount: 0,
      })

      // H1 finishes after restart -> main summarizes -> source session card updates cleanly.
      const sentBeforeH1Report = sessions.sent.length
      sessions.repliesBySession.set(r1.sessionId!, 'Throughput improved by 18%.')
      await restarted.onLocalSessionUpdate({
        sessionId: r1.sessionId!,
        status: 'ready',
        permissionCount: 0,
      })
      await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeH1Report))
      sessions.repliesBySession.set(h1.botSessionId, 'Benchmark finished: +18% throughput.')
      await restarted.onLocalSessionUpdate({
        sessionId: h1.botSessionId,
        status: 'ready',
        permissionCount: 0,
      })

      expect(sessions.handoffs.find((h) => h.entryId === h1.entryId)).toMatchObject({
        sessionId: 'sess-restart-live',
        status: 'completed',
        summary: 'Benchmark finished: +18% throughput.',
      })

      // Also verify restart recovery when a work request already reached terminal state before restart
      // (e.g. crash occurred during the debounce window before main summary ran).
      const h3 = await restarted.handoff({
        byUser: true,
        botId: bot.id,
        sessionId: 'sess-restart-terminal',
        text: 'Generate changelog',
      })
      const r3 = await restarted.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Generate changelog',
        prompt: 'Generate changelog',
        source: { kind: 'main', sessionId: h3.botSessionId, hostId: null },
      })
      sessions.repliesBySession.set(h3.botSessionId, 'Dispatched changelog generation.')
      await restarted.onLocalSessionUpdate({
        sessionId: h3.botSessionId,
        status: 'ready',
        permissionCount: 0,
      })
      sessions.repliesBySession.set(r3.sessionId!, 'Changelog generated for v0.2.0.')
      await restarted.onLocalSessionUpdate({
        sessionId: r3.sessionId!,
        status: 'ready',
        permissionCount: 0,
      })
      // Dispose immediately before the debounce timer fires to simulate a mid-report restart.
      await restarted.dispose()

      const restartedAgain = new BotManager({
        userDataPath: tmpDir,
        platform: 'darwin',
        hostName: () => 'MacBook Pro',
        settings: () => settings,
        projects: () => projects,
        agents: () => agents,
        sessions: sessions.bridge,
        emit: (event) => events.push(event),
        log: () => {},
        reportDebounceMs: 10,
      })
      try {
        await restartedAgain.load()
        expect(sessions.handoffs.find((h) => h.entryId === h3.entryId)).toMatchObject({
          sessionId: 'sess-restart-terminal',
          status: 'completed',
          summary: 'Changelog generated for v0.2.0.',
        })
      } finally {
        await restartedAgain.dispose()
      }
    } finally {
      await restarted.dispose()
    }
  })

  it('migrates legacy targetMode and scope to grants on first read and stops writing legacy fields', async () => {
    const legacyLocalDir = path.join(tmpDir, 'bots', 'bot-migloc001')
    const legacySelDir = path.join(tmpDir, 'bots', 'bot-migsel001')
    const legacyAllDir = path.join(tmpDir, 'bots', 'bot-migall001')
    await Promise.all([
      mkdir(legacyLocalDir, { recursive: true }),
      mkdir(legacySelDir, { recursive: true }),
      mkdir(legacyAllDir, { recursive: true }),
    ])
    const base = {
      description: '',
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
      agentId: 'claude-code',
      model: null,
      effort: null,
      scope: { level: 'edit', web: true },
      limits: { maxConcurrent: 2, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 5 },
      paused: false,
      mainSessionId: null,
      createdAt: 100,
      updatedAt: 100,
    }
    await writeFile(
      path.join(legacyLocalDir, 'bot.json'),
      JSON.stringify({
        ...base,
        id: 'bot-migloc001',
        name: 'Legacy Local',
        handle: 'migloc',
        targetMode: 'local',
        targets: [],
      }),
    )
    await writeFile(
      path.join(legacySelDir, 'bot.json'),
      JSON.stringify({
        ...base,
        id: 'bot-migsel001',
        name: 'Legacy Selected',
        handle: 'migsel',
        targetMode: 'selected',
        targets: [
          { hostId: null, projectPath: '/Users/dev/app', projectName: 'app' },
          { hostId: 'host-linux', projectPath: '/srv/api', projectName: 'api' },
        ],
        scope: { level: 'commands', web: false },
      }),
    )
    await writeFile(
      path.join(legacyAllDir, 'bot.json'),
      JSON.stringify({
        ...base,
        id: 'bot-migall001',
        name: 'Legacy All',
        handle: 'migall',
        targetMode: 'all',
        targets: [],
        scope: { level: 'read', web: true },
      }),
    )

    let remoteOnline = false
    const pairedRemotes: BotHostTarget[] = [
      {
        hostId: 'host-linux',
        name: 'Linux Build Box',
        platform: 'linux',
        online: true,
        self: false,
        projects: [{ path: '/srv/api', name: 'api' }],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: null,
      },
    ]

    const projects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ]
    const migratedMgr = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => [
        fakeAgent('claude-code', 'Claude Code', true),
        fakeAgent('codex', 'Codex', true),
      ],
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        if (call.kind === 'list_targets') {
          if (!remoteOnline) return { ok: false, code: 'offline', message: 'Bridge not ready' }
          return { ok: true, data: pairedRemotes }
        }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: 'remote-mig-1', branch: null } }
        }
        return { ok: true, data: null }
      },
      emit: (event) => events.push(event),
      log: () => {},
      reportDebounceMs: 10,
    })

    try {
      await migratedMgr.load()

      // 1. Legacy 'local' at edit -> this computer, read-write files.
      const loc = await migratedMgr.get('bot-migloc001')
      expect(loc.grants).toEqual([{ kind: 'computer', hostId: null, level: 'full' }])

      // 2. Legacy 'selected' at commands -> one project grant per project.
      const sel = await migratedMgr.get('bot-migsel001')
      expect(sel.grants).toEqual([
        { kind: 'project', hostId: null, path: '/Users/dev/app', name: 'app', level: 'full' },
        {
          kind: 'project',
          hostId: 'host-linux',
          path: '/srv/api',
          name: 'api',
          level: 'full',
        },
      ])

      // 3. Legacy 'all' at read keeps this computer only; paired computers are never added.
      const all = await migratedMgr.get('bot-migall001')
      expect(all.grants).toEqual([{ kind: 'computer', hostId: null, level: 'read' }])
      remoteOnline = true
      await expect(
        migratedMgr.dispatch({
          botId: 'bot-migall001',
          targetHostId: 'host-linux',
          projectPath: '/srv/api',
          title: 'Should block remote host',
          prompt: 'Try a computer the legacy Bot never named',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })

      // 4. The next save writes grants and drops every legacy field.
      await migratedMgr.update('bot-migsel001', { name: 'Legacy Selected 2' })
      const persisted = JSON.parse(
        await readFile(path.join(legacySelDir, 'bot.json'), 'utf8'),
      ) as Record<string, unknown>
      expect(persisted.grants).toEqual(sel.grants)
      for (const key of [
        'authorizedHosts',
        'targetMode',
        'targets',
        'scope',
        'unassignedTargetPolicy',
        'legacyExpandAllPending',
        'ownerPermissionMode',
      ]) {
        expect(persisted).not.toHaveProperty(key)
      }
    } finally {
      await migratedMgr.dispose()
    }
  })

  it('asks for missing grants with Deny, Just this once and Add to grants at an adjustable level', async () => {
    const remotes: BotHostTarget[] = [
      {
        hostId: 'host-linux',
        name: 'Linux Build Box',
        platform: 'linux',
        online: true,
        self: false,
        projects: [
          { path: '/srv/api', name: 'api' },
          { path: '/srv/billing', name: 'billing' },
        ],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: { cpuPct: 55, memPct: 68, workingSessions: 2 },
      },
      {
        hostId: 'host-gpu',
        name: 'GPU Workstation',
        platform: 'linux',
        online: true,
        self: false,
        projects: [{ path: '/srv/models', name: 'models' }],
        agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
        load: { cpuPct: 90, memPct: 80, workingSessions: 3 },
      },
    ]
    const projects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
      { path: '/Users/dev/private', name: 'private', missing: false, lastOpenedAt: 1000 },
    ]
    const isolatedMgr = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => [
        fakeAgent('claude-code', 'Claude Code', true),
        fakeAgent('codex', 'Codex', true),
      ],
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') return { ok: true, data: remotes }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: `remote-jit-${remoteCalls.length}`, branch: null } }
        }
        return { ok: true, data: null }
      },
      emit: (event) => events.push(event),
      log: () => {},
      reportDebounceMs: 10,
    })

    try {
      await isolatedMgr.load()
      // Create a Bot authorized only for local '/Users/dev/app' (selected_projects), ask policy.
      const bot = await isolatedMgr.create({
        name: 'JIT Bot',
        handle: 'jitbot',
        agentId: 'claude-code',
        authorizedHosts: [
          {
            hostId: null,
            projectMode: 'selected_projects',
            projects: [{ path: '/Users/dev/app', name: 'app' }],
          },
        ],
      })
      const mainSessionId = await isolatedMgr.ensureMainSession(bot.id)

      const askedTargetCards: BotTargetAccessAsk[] = []
      let nextTargetAnswer: BotTargetAccessAnswer = { decision: 'decline' }
      const tools = new BotTools({
        list: () => isolatedMgr.list(),
        get: (id) => isolatedMgr.get(id),
        findByHandle: (h) => {
          const found = isolatedMgr.findByHandle(h)
          return found
            ? {
                ...found,
                ...legacyView(found),
                roleMarkdown: '',
                status: 'idle',
                unread: found.unread === true,
                activeCount: 0,
                needsYouCount: 0,
                pendingHostCount: 0,
                todayCount: 0,
                memoryCount: 0,
                lastActivityAt: null,
              }
            : null
        },
        create: (d) => isolatedMgr.create(d),
        update: (id, c) => isolatedMgr.update(id, c),
        delete: (id) => isolatedMgr.delete(id),
        inspectTargetAccess: (p) => isolatedMgr.inspectTargetAccess(p),
        applyTargetAccessGrant: (p) => isolatedMgr.applyTargetAccessGrant(p),
        workOf: (id) => isolatedMgr.workOf(id),
        handoff: (p) => isolatedMgr.handoff(p),
        countSessions: (id) => isolatedMgr.countSessions(id),
        allowAgentHandoff: () => true,
        botIdOfSession: (sid) =>
          sid === mainSessionId || sid === 'other-bot-sess' ? bot.id : null,
        sessionAgent: () => 'claude-code',
        agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
        ask: () => null,
        settle: () => {},
        askTargetAccess: (_sessionId, ask) => {
          askedTargetCards.push(ask)
          return {
            entryId: `card-${askedTargetCards.length}`,
            answer: Promise.resolve(nextTargetAnswer),
          }
        },
      })

      const main = { sessionId: mainSessionId, project: '/tmp' }
      const grantsOnDisk = async () =>
        (
          JSON.parse(await readFile(path.join(tmpDir, 'bots', bot.id, 'bot.json'), 'utf8')) as {
            grants: unknown[]
          }
        ).grants

      // 1. Just this once at a lowered level unlocks the project without touching bot.json.
      nextTargetAnswer = {
        decision: 'allow_once',
        projectMode: 'selected_projects',
        projectPaths: ['/srv/api'],
        level: 'read',
      }
      const onceRes = await tools.call(main, REQUEST_BOT_TARGET_ACCESS, {
        hostId: 'host-linux',
        level: 'commands',
        reason: 'Inspect Linux API build failure',
      })
      expect(onceRes.isError).toBeUndefined()
      expect(askedTargetCards).toHaveLength(1)
      expect(askedTargetCards[0]?.level).toBe('commands')
      expect(askedTargetCards[0]?.availableProjects.map((p) => p.path)).toEqual([
        '/srv/api',
        '/srv/billing',
      ])
      expect(onceRes.structuredContent).toMatchObject({
        outcome: 'allow_once',
        hostId: 'host-linux',
        level: 'read',
        unlockedProjects: [{ path: '/srv/api', name: 'api' }],
      })
      expect(await grantsOnDisk()).toEqual([
        { kind: 'project', hostId: null, path: '/Users/dev/app', name: 'app', level: 'full' },
      ])
      const once = await isolatedMgr.checkDispatchTarget({
        botId: bot.id,
        sessionId: mainSessionId,
        targetHostId: 'host-linux',
        projectPath: '/srv/api',
      })
      expect(once.verdict.ok).toBe(true)
      // Another session does not inherit a one-time grant.
      const other = await isolatedMgr.checkDispatchTarget({
        botId: bot.id,
        sessionId: 'other-bot-sess',
        targetHostId: 'host-linux',
        projectPath: '/srv/api',
      })
      expect(other.verdict.ok).toBe(false)

      // 2. start_session from the main chat asks with the card; a one-dispatch grant persists nothing.
      nextTargetAnswer = {
        decision: 'allow_once',
        projectMode: 'selected_projects',
        projectPaths: ['/srv/billing'],
      }
      const dispatchOnce = await tools.requestForDispatch(main, {
        hostId: 'host-linux',
        projectPath: '/srv/billing',
        level: 'commands',
        reason: 'Start "Billing check"',
      })
      expect(dispatchOnce).toEqual({ kind: 'granted', level: 'commands', once: true })
      expect(askedTargetCards[1]?.requestedProjectPath).toBe('/srv/billing')
      expect(
        (
          await isolatedMgr.checkDispatchTarget({
            botId: bot.id,
            sessionId: mainSessionId,
            targetHostId: 'host-linux',
            projectPath: '/srv/billing',
          })
        ).verdict.ok,
      ).toBe(false)

      // 3. Add to grants persists a project grant at the answered level.
      nextTargetAnswer = {
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: ['/srv/models'],
        level: 'write',
      }
      const permanent = await tools.requestForDispatch(main, {
        hostId: 'host-gpu',
        projectPath: '/srv/models',
        level: 'full',
        reason: 'Start "Train checkpoint"',
      })
      expect(permanent).toEqual({ kind: 'granted', level: 'write', once: false })
      expect(await grantsOnDisk()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'project',
            hostId: 'host-gpu',
            path: '/srv/models',
            level: 'full',
          }),
        ]),
      )

      // 4. Deny leaves the target ungranted.
      nextTargetAnswer = { decision: 'decline' }
      const denied = await tools.requestForDispatch(main, {
        hostId: 'host-gpu',
        projectPath: '/srv/models-2',
        level: 'read',
        reason: 'Start "Other"',
      })
      expect(denied.kind).toBe('not_granted')

      // 5. An unregistered path on a granted computer is refused without a card.
      const cardsBefore = askedTargetCards.length
      const unregistered = await isolatedMgr.checkDispatchTarget({
        botId: bot.id,
        sessionId: mainSessionId,
        targetHostId: null,
        projectPath: '/etc',
      })
      expect(unregistered.verdict.ok).toBe(false)
      expect(askedTargetCards.length).toBe(cardsBefore)
    } finally {
      await isolatedMgr.dispose()
    }
  })

  it('upgrades lower grant levels (read -> full, commands -> full), expands project scope, and avoids already_authorized false positives (#4272)', async () => {
    const base = await realpath(tmpDir)
    const appDir = path.join(base, 'app')
    const apiDir = path.join(base, 'api')
    const extraDir = path.join(base, 'notes-dir')
    await mkdir(appDir, { recursive: true })
    await mkdir(apiDir, { recursive: true })
    await mkdir(extraDir, { recursive: true })

    const remotes: BotHostTarget[] = [
      {
        hostId: 'host-win',
        name: 'Win11 Box',
        platform: 'win32',
        online: true,
        self: false,
        projects: [
          { path: 'C:\\repo\\alpha', name: 'alpha' },
          { path: 'C:\\repo\\beta', name: 'beta' },
        ],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: { cpuPct: 10, memPct: 30, workingSessions: 0 },
      },
    ]
    const projects: Project[] = [
      { path: appDir, name: 'app', missing: false, lastOpenedAt: 1000 },
      { path: apiDir, name: 'api', missing: false, lastOpenedAt: 1000 },
    ]

    const upgradeMgr = new BotManager({
      userDataPath: path.join(base, 'upgrade-data'),
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => [
        fakeAgent('claude-code', 'Claude Code', true),
        fakeAgent('codex', 'Codex', true),
      ],
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        if (call.kind === 'list_targets') return { ok: true, data: remotes }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: 'remote-upgrade-1', branch: null } }
        }
        return { ok: true, data: null }
      },
      emit: (event) => events.push(event),
      log: () => {},
      reportDebounceMs: 10,
    })

    try {
      await upgradeMgr.load()
      // 初始授权：本地整机 read、本地普通文件夹 extraDir read、远端 Win11 项目 alpha（小写路径）commands
      const bot = await upgradeMgr.create({
        name: 'Upgrade Bot',
        handle: 'upgradebot',
        agentId: 'claude-code',
        grants: [
          { kind: 'computer', hostId: null, hostName: 'MacBook Pro', level: 'read' },
          { kind: 'folder', hostId: null, path: extraDir, name: 'notes-dir', level: 'read' },
          {
            kind: 'project',
            hostId: 'host-win',
            hostName: 'Win11 Box',
            path: 'c:\\repo\\alpha',
            name: 'alpha',
            level: 'commands',
          },
        ],
      })
      const mainSessionId = await upgradeMgr.ensureMainSession(bot.id)
      const askedCards: BotTargetAccessAsk[] = []
      let nextAnswer: BotTargetAccessAnswer = { decision: 'decline' }
      const tools = new BotTools({
        list: () => upgradeMgr.list(),
        get: (id) => upgradeMgr.get(id),
        findByHandle: () => null,
        create: (d) => upgradeMgr.create(d),
        update: (id, c) => upgradeMgr.update(id, c),
        delete: (id) => upgradeMgr.delete(id),
        inspectTargetAccess: (p) => upgradeMgr.inspectTargetAccess(p),
        applyTargetAccessGrant: (p) => upgradeMgr.applyTargetAccessGrant(p),
        workOf: (id) => upgradeMgr.workOf(id),
        handoff: (p) => upgradeMgr.handoff(p),
        countSessions: (id) => upgradeMgr.countSessions(id),
        allowAgentHandoff: () => true,
        botIdOfSession: (sid) => (sid === mainSessionId ? bot.id : null),
        sessionAgent: () => 'claude-code',
        agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
        ask: () => null,
        settle: () => {},
        askTargetAccess: (_sessionId, ask) => {
          askedCards.push(ask)
          return { entryId: `card-${askedCards.length}`, answer: Promise.resolve(nextAnswer) }
        },
      })
      const caller = { sessionId: mainSessionId, project: '/tmp' }

      // 1. 已有等级已满足（read >= read）：直接返回 already_authorized 且不弹卡
      const satisfiedRead = await tools.call(caller, REQUEST_BOT_TARGET_ACCESS, {
        hostId: null,
        level: 'read',
        reason: '读取本地项目文件',
      })
      expect(satisfiedRead.isError).toBeUndefined()
      expect(askedCards).toHaveLength(0)
      expect(satisfiedRead.structuredContent).toMatchObject({
        outcome: 'already_authorized',
        level: 'read',
      })

      // 2. read -> full（本地整机升级）：不得返回 already_authorized，且卡片中低权限项目不应被标记为已授权
      nextAnswer = {
        decision: 'allow_permanent',
        projectMode: 'all_projects',
        projectPaths: [],
        level: 'full',
      }
      const upgradedComputer = await tools.call(caller, REQUEST_BOT_TARGET_ACCESS, {
        hostId: null,
        level: 'full',
        reason: '需要完整权限执行派活构建',
      })
      expect(upgradedComputer.isError).toBeUndefined()
      expect(askedCards).toHaveLength(1)
      expect(askedCards[0]).toMatchObject({
        hostId: null,
        level: 'full',
        existingProjects: [],
      })
      expect(upgradedComputer.structuredContent).toMatchObject({
        outcome: 'allow_permanent',
        projectMode: 'all_projects',
        level: 'full',
      })

      // 升级完成后，再次请求 full 应返回 already_authorized，且实际 dispatch 以 full 权限启动
      const afterComputerUpgrade = await tools.call(caller, REQUEST_BOT_TARGET_ACCESS, {
        hostId: null,
        level: 'full',
        reason: '复核完整权限',
      })
      expect(askedCards).toHaveLength(1)
      expect(afterComputerUpgrade.structuredContent).toMatchObject({
        outcome: 'already_authorized',
        level: 'full',
      })
      const dispatched = await upgradeMgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: appDir,
        title: 'Run full task',
        prompt: 'Verify full level dispatch',
        source: { kind: 'main', sessionId: mainSessionId, hostId: null },
      })
      expect(dispatched.level).toBe('full')

      // 3. 本地整机已为 full，但普通文件夹 extraDir 仍只有 read：请求 extraDir full 不得被整机授权误判为 already_authorized
      nextAnswer = {
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: [extraDir],
        level: 'full',
      }
      const upgradedFolder = await tools.call(caller, REQUEST_BOT_TARGET_ACCESS, {
        hostId: null,
        projectPath: extraDir,
        level: 'full',
        reason: '需要升级普通文件夹权限为完整访问',
      })
      expect(upgradedFolder.isError).toBeUndefined()
      expect(askedCards).toHaveLength(2)
      expect(askedCards[1]).toMatchObject({
        requestedFolder: true,
        requestedProjectPath: extraDir,
        level: 'full',
      })
      expect(upgradedFolder.structuredContent).toMatchObject({
        outcome: 'allow_permanent',
        level: 'full',
      })
      // 升级普通文件夹后请求 commands（full >= commands）应返回 already_authorized
      const satisfiedFolder = await tools.call(caller, REQUEST_BOT_TARGET_ACCESS, {
        hostId: null,
        projectPath: extraDir,
        level: 'commands',
        reason: '复核普通文件夹命令权限',
      })
      expect(askedCards).toHaveLength(2)
      expect(satisfiedFolder.structuredContent).toMatchObject({
        outcome: 'already_authorized',
        level: 'full',
      })

      // 4. commands -> full（远端 Win11 单项目升级，含路径大小写差异去重）与项目范围扩大
      const satisfiedAlphaCmd = await tools.call(caller, REQUEST_BOT_TARGET_ACCESS, {
        hostId: 'host-win',
        projectPath: 'C:\\repo\\alpha',
        level: 'commands',
        reason: '复核 alpha 命令权限',
      })
      expect(askedCards).toHaveLength(2)
      expect(satisfiedAlphaCmd.structuredContent).toMatchObject({
        outcome: 'already_authorized',
        level: 'full',
      })

      // A commands grant from before is kept as write, which is full access, so asking for full
      // finds it granted already.
      const upgradedAlpha = await tools.call(caller, REQUEST_BOT_TARGET_ACCESS, {
        hostId: 'host-win',
        projectPath: 'C:\\repo\\alpha',
        level: 'full',
        reason: '需要将 alpha 从 commands 升级为 full',
      })
      expect(upgradedAlpha.isError).toBeUndefined()
      expect(askedCards).toHaveLength(2)
      expect(upgradedAlpha.structuredContent).toMatchObject({
        outcome: 'already_authorized',
        level: 'full',
      })
      // The commands grant from before is saved as full, under the path it was given with.
      const winAlphaGrants = (await upgradeMgr.get(bot.id)).grants.filter(
        (g) => g.kind === 'project' && g.hostId === 'host-win',
      )
      expect(winAlphaGrants).toHaveLength(1)
      expect(winAlphaGrants[0]).toMatchObject({
        kind: 'project',
        hostId: 'host-win',
        path: 'c:\\repo\\alpha',
        level: 'full',
      })

      // 5. 请求扩大项目范围（未指定 projectPath、要求 full）：已满足 full 的 alpha 在 existingProjects 中，未授权的 beta 保持可选
      nextAnswer = { decision: 'decline' }
      const expandScope = await tools.call(caller, REQUEST_BOT_TARGET_ACCESS, {
        hostId: 'host-win',
        level: 'full',
        reason: '扩大到 Win11 主机上的其他项目',
      })
      expect(expandScope.isError).toBeUndefined()
      expect(askedCards).toHaveLength(3)
      expect(askedCards[2]).toMatchObject({
        hostId: 'host-win',
        requestedProjectPath: null,
        level: 'full',
        existingProjects: ['C:\\repo\\alpha'],
      })
      expect(expandScope.structuredContent).toMatchObject({ outcome: 'decline', authorized: false })
    } finally {
      await upgradeMgr.dispose()
    }
  })

  it('matches a local target typed through a symlink against registered projects and grants', async () => {
    const base = await realpath(tmpDir)
    const realProj = path.join(base, 'real', 'proj')
    await mkdir(realProj, { recursive: true })
    const typed = path.join(base, 'alias')
    await symlink(realProj, typed)
    const projects: Project[] = [
      { path: realProj, name: 'proj', missing: false, lastOpenedAt: 1000 },
    ]
    const linkedMgr = new BotManager({
      userDataPath: path.join(base, 'data'),
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      remote: async (): Promise<BotRemoteAnswer> => ({ ok: true, data: [] }),
      emit: (event) => events.push(event),
      log: () => {},
      reportDebounceMs: 10,
    })
    try {
      await linkedMgr.load()
      const granted = await linkedMgr.create({
        name: 'Dev',
        handle: 'dev',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: realProj, name: 'proj', level: 'read' }],
      })
      const checked = await linkedMgr.checkDispatchTarget({
        botId: granted.id,
        targetHostId: null,
        projectPath: typed,
      })
      expect(checked.verdict).toMatchObject({ ok: true, project: { path: realProj } })

      const inspected = await linkedMgr.inspectTargetAccess({
        botId: granted.id,
        sessionId: 'main',
        hostId: null,
        projectPath: typed,
        reason: 'Start',
        level: 'full',
      })
      expect(inspected).toMatchObject({ kind: 'ask', card: { requestedProjectPath: realProj } })

      const request = await linkedMgr.dispatch({
        botId: granted.id,
        targetHostId: null,
        projectPath: typed,
        title: 'Fix add',
        prompt: 'Fix the add function',
      })
      expect(request.projectPath).toBe(realProj)

      // "Just this once" for the path as the agent typed it.
      const ungranted = await linkedMgr.create({
        name: 'Ops',
        handle: 'ops',
        agentId: 'claude-code',
      })
      const once = await linkedMgr.dispatch({
        botId: ungranted.id,
        targetHostId: null,
        projectPath: typed,
        title: 'Check add',
        prompt: 'Check the add function',
        once: 'commands',
      })
      expect(once.projectPath).toBe(realProj)

      // A path that does not exist is still refused.
      const missing = await linkedMgr.checkDispatchTarget({
        botId: granted.id,
        targetHostId: null,
        projectPath: path.join(base, 'missing'),
      })
      expect(missing.verdict.ok).toBe(false)
    } finally {
      await linkedMgr.dispose()
    }
  })

  it('asks for a plain folder as a folder grant and returns a refused start as a reason', async () => {
    const base = await realpath(tmpDir)
    const proj = path.join(base, 'proj')
    const other = path.join(base, 'other')
    await mkdir(proj, { recursive: true })
    await mkdir(other, { recursive: true })
    const projects: Project[] = [{ path: proj, name: 'proj', missing: false, lastOpenedAt: 1000 }]
    const mgr = new BotManager({
      userDataPath: path.join(base, 'data'),
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      remote: async (): Promise<BotRemoteAnswer> => ({ ok: true, data: [] }),
      emit: (event) => events.push(event),
      log: () => {},
      reportDebounceMs: 10,
    })
    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'Dev',
        handle: 'dev',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: proj, name: 'proj', level: 'commands' }],
      })
      const mainSessionId = await mgr.ensureMainSession(bot.id)
      const cards: BotTargetAccessAsk[] = []
      let answer: BotTargetAccessAnswer = { decision: 'decline' }
      const tools = new BotTools({
        list: () => mgr.list(),
        get: (id) => mgr.get(id),
        findByHandle: () => null,
        create: (d) => mgr.create(d),
        update: (id, c) => mgr.update(id, c),
        delete: (id) => mgr.delete(id),
        inspectTargetAccess: (p) => mgr.inspectTargetAccess(p),
        applyTargetAccessGrant: (p) => mgr.applyTargetAccessGrant(p),
        workOf: (id) => mgr.workOf(id),
        handoff: (p) => mgr.handoff(p),
        countSessions: (id) => mgr.countSessions(id),
        allowAgentHandoff: () => true,
        botIdOfSession: (sid) => (sid === mainSessionId ? bot.id : null),
        sessionAgent: () => 'claude-code',
        agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
        ask: () => null,
        settle: () => {},
        askTargetAccess: (_sessionId, ask) => {
          cards.push(ask)
          return { entryId: `card-${cards.length}`, answer: Promise.resolve(answer) }
        },
      })
      const start = (projectPath: string) =>
        mgr.dispatchAsking(
          {
            botId: bot.id,
            targetHostId: null,
            projectPath,
            title: 'Look',
            prompt: 'Look around',
            source: { kind: 'main', sessionId: mainSessionId, hostId: null },
          },
          mainSessionId,
          (target) =>
            tools.requestForDispatch(
              { sessionId: mainSessionId, project: '' },
              { ...target, level: 'commands', reason: 'Start "Look"' },
            ),
        )
      const folderGrants = async () =>
        (await mgr.get(bot.id)).grants.filter((grant) => grant.kind === 'folder')

      // Deny comes back as a reason, not an error.
      const denied = await start(other)
      expect(denied.ok).toBe(false)
      expect(cards[0]).toMatchObject({
        requestedFolder: true,
        requestedProjectPath: other,
        requestedProjectName: 'other',
        availableProjects: [],
      })

      // Just this once starts the work and keeps nothing.
      answer = { decision: 'allow_once', projectMode: 'selected_projects', projectPaths: [] }
      const once = await start(other)
      expect(once).toMatchObject({ ok: true, request: { projectPath: other } })
      expect(await folderGrants()).toEqual([])

      // Add to grants keeps the folder at the level answered.
      answer = {
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: [],
        level: 'write',
      }
      expect((await start(other)).ok).toBe(true)
      expect(await folderGrants()).toEqual([
        expect.objectContaining({ kind: 'folder', hostId: null, path: other, level: 'full' }),
      ])

      // A missing or unsafe folder is refused without a card.
      const asked = cards.length
      expect(await start(path.join(base, 'missing'))).toMatchObject({ ok: false })
      expect(await start('/etc')).toMatchObject({ ok: false })
      expect(cards.length).toBe(asked)
    } finally {
      await mgr.dispose()
    }
  })

  it('dispatches workspace and own-workspace-path ops requests into Bot space without attaching to unrelated sidebar projects (#5016)', async () => {
    const base = await realpath(tmpDir)
    const userDataPath = path.join(base, 'ops-data')
    const firstProject = path.join(base, 'first-sidebar-project')
    const secondProject = path.join(base, 'second-project')
    await mkdir(firstProject, { recursive: true })
    await mkdir(secondProject, { recursive: true })
    const projects: Project[] = [
      { path: firstProject, name: 'first-sidebar-project', missing: false, lastOpenedAt: 2 },
      { path: secondProject, name: 'second-project', missing: false, lastOpenedAt: 1 },
    ]
    const mgr = new BotManager({
      userDataPath,
      platform: 'darwin',
      hostName: () => 'Test Mac',
      settings: () => settings,
      projects: () => projects,
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      remote: async (): Promise<BotRemoteAnswer> => ({ ok: true, data: [] }),
      emit: (event) => events.push(event),
      log: () => {},
      reportDebounceMs: 10,
    })
    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'Ops Assistant',
        handle: 'ops',
        agentId: 'claude-code',
        grants: [
          { kind: 'project', hostId: null, path: firstProject, level: 'commands' },
          { kind: 'project', hostId: null, path: secondProject, level: 'commands' },
        ],
      })
      const peerBot = await mgr.create({
        name: 'Peer Bot',
        handle: 'peer',
        agentId: 'claude-code',
        grants: [],
      })
      const sent = await mgr.sendMain({ botId: bot.id, text: 'Check docker containers on prod' })
      const mainSessionId = sent.sessionId
      const ownWorkspace = path.join(userDataPath, 'bots', bot.id, 'workspace')
      const peerWorkspace = path.join(userDataPath, 'bots', peerBot.id, 'workspace')
      await mkdir(peerWorkspace, { recursive: true })
      const ask = vi.fn(async () => ({
        kind: 'not_granted' as const,
        message: 'should not prompt for Bot workspace',
        waiting: false,
      }))

      // 1. Explicit workspace: true runs in Bot workspace with registerProject: false and no grant card.
      const viaWorkspaceFlag = await mgr.dispatchAsking(
        {
          botId: bot.id,
          targetHostId: null,
          projectPath: '',
          workspace: true,
          title: 'Docker health check',
          prompt: 'Inspect Docker containers via SSH',
          source: { kind: 'main', sessionId: mainSessionId, hostId: null },
        },
        mainSessionId,
        ask,
      )
      expect(viaWorkspaceFlag.ok).toBe(true)
      if (viaWorkspaceFlag.ok) {
        expect(viaWorkspaceFlag.request.workspace).toBe(true)
        expect(viaWorkspaceFlag.request.projectPath).toBe(ownWorkspace)
        expect(viaWorkspaceFlag.request.projectPath).not.toBe(firstProject)
        expect(viaWorkspaceFlag.request.worktree).toBe(false)
      }
      expect(ask).not.toHaveBeenCalled()
      expect(sessions.bridge.createWorkSession).toHaveBeenLastCalledWith(
        expect.objectContaining({
          projectPath: ownWorkspace,
          registerProject: false,
        }),
      )

      // 2. Passing the Bot's own workspace directory path as projectPath also routes to workspace without prompting.
      const viaOwnPath = await mgr.dispatchAsking(
        {
          botId: bot.id,
          targetHostId: null,
          projectPath: ownWorkspace,
          title: 'SSH log sweep',
          prompt: 'Collect container logs via SSH',
          source: { kind: 'main', sessionId: mainSessionId, hostId: null },
        },
        mainSessionId,
        ask,
      )
      expect(viaOwnPath.ok).toBe(true)
      if (viaOwnPath.ok) {
        expect(viaOwnPath.request.workspace).toBe(true)
        expect(viaOwnPath.request.projectPath).toBe(ownWorkspace)
      }
      expect(ask).not.toHaveBeenCalled()

      // 3. Passing another Bot's workspace path stays refused (preserves Bot isolation).
      const viaPeerPath = await mgr.dispatchAsking(
        {
          botId: bot.id,
          targetHostId: null,
          projectPath: peerWorkspace,
          title: 'Cross-bot probe',
          prompt: 'Should fail',
          source: { kind: 'main', sessionId: mainSessionId, hostId: null },
        },
        mainSessionId,
        ask,
      )
      expect(viaPeerPath.ok).toBe(false)

      // 4. Main context preamble explicitly guides non-project tasks to omit project / pass null.
      const preamble = (await mgr.mainContextPreamble(bot.id, mainSessionId)) ?? ''
      expect(preamble).toContain('project: null')
      expect(preamble).toMatch(/unrelated project/i)
    } finally {
      await mgr.dispose()
    }
  })

  it('resets unattendedRounds on real user main messages, posts one pause notice at limit, and resumes reports', async () => {
    const bot = await manager.create({
      name: 'Coord Bot',
      handle: 'coord',
      agentId: 'claude-code',
      limits: { maxConcurrent: 4, maxDaily: 50, timeLimitMinutes: 30, maxUnattendedRounds: 2 },
    })
    const { sessionId: mainSessionId } = await manager.sendMain({
      botId: bot.id,
      text: 'Kick off coordination',
    })

    const finishOne = async (n: number) => {
      const req = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: `Task ${n}`,
        prompt: `Run task ${n}`,
      })
      await manager.onLocalSessionUpdate({
        sessionId: req.sessionId!,
        status: 'ready',
        permissionCount: 0,
      })
      await new Promise((r) => setTimeout(r, 30))
    }

    const reportCount = () =>
      sessions.sent.filter((s) => s.sessionId === mainSessionId && s.kettu).length

    // Rounds 1 and 2 deliver automatic reports normally.
    await finishOne(1)
    expect(reportCount()).toBe(1)
    await finishOne(2)
    expect(reportCount()).toBe(2)
    expect(sessions.notices).toHaveLength(0)

    // Round 3 hits maxUnattendedRounds: report is held and a single visible notice is posted.
    await finishOne(3)
    expect(reportCount()).toBe(2)
    expect(sessions.notices).toHaveLength(1)
    expect(sessions.notices[0]).toMatchObject({
      sessionId: mainSessionId,
      severity: 'info',
      cause: 'reports_paused',
    })

    // Round 4 does not spam duplicate pause notices while still waiting for user input.
    await finishOne(4)
    expect(reportCount()).toBe(2)
    expect(sessions.notices).toHaveLength(1)

    // A real user follow-up via normal session input resets unattendedRounds and the pause flag.
    manager.onMainUserMessage(mainSessionId)

    // Subsequent completion resumes automatic reports cleanly.
    await finishOne(5)
    expect(reportCount()).toBe(3)
  })

  it('supports read_bot_work by requestId with get_session-aligned pagination and strict bot isolation', async () => {
    const botA = await manager.create({
      name: 'Bot Alpha',
      handle: 'alpha',
      agentId: 'claude-code',
    })
    const botB = await manager.create({
      name: 'Bot Beta',
      handle: 'beta',
      agentId: 'claude-code',
    })
    const { sessionId: mainA } = await manager.sendMain({ botId: botA.id, text: 'Start A' })
    await manager.sendMain({ botId: botB.id, text: 'Start B' })

    const longReply = `${'Line of detailed analysis with emoji 🚀 and 中文.\n'.repeat(280)}FINAL_MARKER`
    const reqA = await manager.dispatch({
      botId: botA.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Deep audit',
      prompt: 'Audit everything',
    })
    sessions.repliesBySession.set(reqA.sessionId!, longReply)
    await manager.onLocalSessionUpdate({
      sessionId: reqA.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })

    const reqB = await manager.dispatch({
      botId: botB.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Private task',
      prompt: 'Secret',
    })
    sessions.repliesBySession.set(reqB.sessionId!, 'Top secret beta reply')
    await manager.onLocalSessionUpdate({
      sessionId: reqB.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })

    const tools = new BotTools({
      list: () => manager.list(),
      get: (id) => manager.get(id),
      findByHandle: () => null,
      create: (d) => manager.create(d),
      update: (id, c) => manager.update(id, c),
      delete: (id) => manager.delete(id),
      workOf: (id) => manager.workOf(id),
      readWorkReply: (botId, requestId) => manager.readRequestReply(botId, requestId),
      handoff: (p) => manager.handoff(p),
      countSessions: (id) => manager.countSessions(id),
      allowAgentHandoff: () => true,
      botIdOfSession: (sid) => manager.botIdOfMainSession(sid),
      sessionAgent: () => 'claude-code',
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      ask: () => null,
      settle: () => {},
    })

    const callerA = { sessionId: mainA, project: '/tmp' }

    // Default ledger mode remains concise (140-char preview).
    const listRes = await tools.call(callerA, READ_BOT_WORK, {})
    expect(listRes.isError).toBeUndefined()
    const listText = (listRes.content[0] as { text: string }).text
    expect(listText).toContain(reqA.id)
    expect(listText).not.toContain('FINAL_MARKER')

    // Paging with requestId and default 8 KB UTF-8 page size reassembles the full reply losslessly.
    let offset = 0
    let assembled = ''
    let pages = 0
    while (true) {
      const page = await tools.call(
        callerA,
        READ_BOT_WORK,
        offset === 0 ? { requestId: reqA.id } : { requestId: reqA.id, reply_offset: offset },
      )
      expect(page.isError).toBeUndefined()
      const data = page.structuredContent as {
        reply: string | null
        reply_offset: number
        next_reply_offset: number | null
        reply_length: number
        reply_cut?: boolean
      }
      expect(data.reply_offset).toBe(offset)
      expect(data.reply_length).toBe(longReply.length)
      assembled += data.reply ?? ''
      pages++
      if (data.next_reply_offset === null) {
        expect(data.reply_cut).toBeUndefined()
        break
      }
      expect(data.reply_cut).toBe(true)
      expect((page.content[0] as { text: string }).text).toContain(
        `reply_offset ${data.next_reply_offset}`,
      )
      offset = data.next_reply_offset
      expect(pages).toBeLessThan(10)
    }
    expect(pages).toBeGreaterThan(1)
    expect(assembled).toBe(longReply)

    // Custom reply_limit and past-end reply_offset match get_session semantics.
    const custom = await tools.call(callerA, READ_BOT_WORK, {
      requestId: reqA.id,
      reply_offset: 0,
      reply_limit: 500,
    })
    expect(custom.isError).toBeUndefined()
    const customData = custom.structuredContent as {
      reply: string
      next_reply_offset: number | null
    }
    expect(customData.reply.length).toBeLessThanOrEqual(500)
    expect(customData.next_reply_offset).toBe(customData.reply.length)

    const pastEnd = await tools.call(callerA, READ_BOT_WORK, {
      requestId: reqA.id,
      reply_offset: longReply.length,
    })
    expect(pastEnd.isError).toBeUndefined()
    expect((pastEnd.structuredContent as { reply: string | null }).reply).toBeNull()
    expect(
      (pastEnd.structuredContent as { next_reply_offset: number | null }).next_reply_offset,
    ).toBeNull()

    // Invalid bounds and paging without requestId are rejected.
    for (const bad of [
      { reply_offset: 0 },
      { reply_limit: 100 },
      { requestId: reqA.id, reply_offset: -1 },
      { requestId: reqA.id, reply_offset: 1.5 },
      { requestId: reqA.id, reply_limit: 0 },
      { requestId: reqA.id, reply_limit: 40_000 },
      { requestId: '' },
    ]) {
      const res = await tools.call(callerA, READ_BOT_WORK, bad)
      expect(res.isError).toBe(true)
    }

    // Strict isolation: Bot A cannot read Bot B's work request by requestId.
    const crossBot = await tools.call(callerA, READ_BOT_WORK, { requestId: reqB.id })
    expect(crossBot.isError).toBe(true)
    expect((crossBot.content[0] as { text: string }).text).not.toContain('Top secret beta reply')
  })

  it('tracks active dispatched work for Bot main session hold and refreshes release on state changes', async () => {
    const bot = await manager.create({
      name: 'Hold Bot',
      handle: 'holdbot',
      agentId: 'claude-code',
      grants: [
        { kind: 'computer', hostId: null, level: 'write' },
        { kind: 'computer', hostId: 'host-linux', level: 'write' },
      ],
      limits: { maxConcurrent: 1, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 10 },
    })
    const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Start work' })

    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(false)

    // Offline waiting_host does not hold the main session indefinitely.
    await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/api',
      title: 'Offline task',
      prompt: 'Wait for linux host',
    })
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(false)

    // Local running + queued dispatches keep the main session held.
    const r1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Running task',
      prompt: 'Do work 1',
    })
    const r2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Queued task',
      prompt: 'Do work 2',
    })
    expect(r1.status).toBe('running')
    expect(r2.status).toBe('queued')
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(true)

    // waiting_user also keeps the main session held.
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(true)

    // Cancel r2 and complete r1: held while coalesced report timer is pending, then released.
    await manager.cancelRequest(r2.id)
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(true)

    sessions.refreshReleases.length = 0
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(true)

    await new Promise((r) => setTimeout(r, 30))
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(false)
    expect(sessions.refreshReleases).toContain(mainId)
  })

  it('refreshes bot.memoryCount and emits bot.changed when Bot-scoped memory changes or is undone (#3306)', async () => {
    const memory = new MemoryService({
      root: path.join(tmpDir, 'bot-memory-sync'),
      log: () => {},
      projects: () => [],
      claudeAgents: () => [],
    })
    await memory.load()

    const localEvents: HostEvent[] = []
    const localSessions = makeFakeSessionBridge()
    const localManager = new BotManager({
      userDataPath: path.join(tmpDir, 'bot-memory-sync-data'),
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [],
      sessions: localSessions.bridge,
      memoryCount: async (botId) => (await memory.list({ layer: 'bot', botId })).length,
      memoryIndex: (botId) => memory.botIndex(botId),
      emit: (event) => localEvents.push(event),
      log: () => {},
    })
    memory.onChange((scope) => {
      if (scope?.layer === 'bot') {
        void localManager.onBotMemoryChanged(scope.botId)
      }
    })

    try {
      const bot = await localManager.create({
        name: 'Memory Bot',
        handle: 'membot',
        agentId: 'claude-code',
      })
      const { sessionId: mainId } = await localManager.sendMain({ botId: bot.id, text: 'Hello' })
      expect(bot.memoryCount).toBe(0)

      const waitForBotEventCount = async (minCount: number) => {
        for (let i = 0; i < 2_000; i++) {
          const count = localEvents.filter(
            (e) => e.type === 'bot.changed' && e.bot.id === bot.id,
          ).length
          if (count >= minCount) return
          await new Promise((r) => setTimeout(r, 5))
        }
      }

      localEvents.length = 0
      localSessions.dirtyMainSessions.length = 0

      // Adding a Bot-scoped memory updates bot.memoryCount and emits bot.changed immediately.
      const saved = await memory.save(
        { layer: 'bot', botId: bot.id },
        null,
        {
          title: 'Build host',
          description: 'Prefer Linux box',
          body: 'Use Linux Build Box for CI.',
        },
        { agentId: 'claude-code', sessionId: mainId },
      )
      await waitForBotEventCount(1)
      const afterSave = localEvents
        .filter((e): e is Extract<HostEvent, { type: 'bot.changed' }> => e.type === 'bot.changed')
        .at(-1)
      expect(afterSave?.bot.memoryCount).toBe(1)
      expect(localSessions.dirtyMainSessions).toContain(mainId)

      // Undoing outside a turn end also recomputes bot.memoryCount back to 0 and emits bot.changed.
      localEvents.length = 0
      expect(await memory.undo(saved.undo)).toBe('undone')
      await waitForBotEventCount(1)
      const afterUndo = localEvents
        .filter((e): e is Extract<HostEvent, { type: 'bot.changed' }> => e.type === 'bot.changed')
        .at(-1)
      expect(afterUndo?.bot.memoryCount).toBe(0)

      // Removing a Bot memory directly also decrements bot.memoryCount.
      const saved2 = await memory.save(
        { layer: 'bot', botId: bot.id },
        null,
        { title: 'Release note style', description: 'Keep concise', body: 'Two sentences max.' },
        { agentId: null, sessionId: null },
      )
      await waitForBotEventCount(2)
      localEvents.length = 0
      await memory.remove({ layer: 'bot', botId: bot.id }, saved2.entry.id, {
        agentId: null,
        sessionId: null,
      })
      await waitForBotEventCount(1)
      const afterRemove = localEvents
        .filter((e): e is Extract<HostEvent, { type: 'bot.changed' }> => e.type === 'bot.changed')
        .at(-1)
      expect(afterRemove?.bot.memoryCount).toBe(0)

      // Non-Bot memory changes must not trigger bot.changed for this Bot.
      localEvents.length = 0
      await memory.save(
        { layer: 'global' },
        null,
        { title: 'Global note', description: 'User preference', body: 'Short answers.' },
        { agentId: null, sessionId: null },
      )
      await new Promise((r) => setTimeout(r, 20))
      expect(localEvents.filter((e) => e.type === 'bot.changed')).toHaveLength(0)
    } finally {
      await localManager.dispose()
    }
  })

  it('computes local BotHostTarget.load.workingSessions from host-wide active sessions (#3272)', async () => {
    let hostWorkingCount = 0
    const localSessions = makeFakeSessionBridge()
    localSessions.bridge.countWorkingSessions = () => hostWorkingCount

    const localManager = new BotManager({
      userDataPath: path.join(tmpDir, 'bot-working-count-data'),
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [],
      sessions: localSessions.bridge,
      emit: () => {},
      log: () => {},
    })

    try {
      // With no dispatched Bot requests, an active Bot main thread or regular session still reports workingSessions.
      hostWorkingCount = 2
      const targetsRunning = await localManager.listTargets()
      const selfRunning = targetsRunning.find((t) => t.self)
      expect(selfRunning?.load?.workingSessions).toBe(2)

      hostWorkingCount = 0
      const targetsIdle = await localManager.listTargets()
      const selfIdle = targetsIdle.find((t) => t.self)
      expect(selfIdle?.load?.workingSessions).toBe(0)
    } finally {
      await localManager.dispose()
    }
  })

  it('forwards structured image and file attachments on the initial sendMain turn and rejects empty prompts (#3221)', async () => {
    const bot = await manager.create({
      name: 'Triage Bot',
      handle: 'triage',
      agentId: 'claude-code',
    })

    // Empty text with no content must fail before creating a main session.
    await expect(manager.sendMain({ botId: bot.id, text: '   ' })).rejects.toThrow()
    expect(sessions.createdMainTitles).toHaveLength(0)

    const imageAttachment = {
      id: 'att-img-1',
      type: 'image' as const,
      name: 'Image 1',
      uri: null,
      mimeType: 'image/png',
      size: 2048,
      sent: null,
      thumb: 'data:image/png;base64,AAAA',
      blob: null,
    }
    const fileAttachment = {
      id: 'att-file-1',
      type: 'file' as const,
      name: 'crash.log',
      uri: 'file:///tmp/crash.log',
      mimeType: 'text/plain',
      size: 512,
      sent: null,
      thumb: null,
      blob: null,
    }

    // Attachment-only first message creates the main session using the first attachment's name and forwards the attachment ref.
    const first = await manager.sendMain({
      botId: bot.id,
      text: '',
      content: [{ type: 'ref', ref: { kind: 'attachment', attachment: imageAttachment } }],
    })
    expect(first.bot.mainSessionId).toBe(first.sessionId)
    expect(sessions.createdMainTitles.at(-1)).toEqual({
      sessionId: first.sessionId,
      title: 'Image 1',
    })
    expect(sessions.bridge.sendMessage).toHaveBeenLastCalledWith(first.sessionId, [
      { type: 'ref', ref: { kind: 'attachment', attachment: imageAttachment } },
    ])

    // Text + multiple attachments on a fresh main thread preserves the full UserContent block array.
    await manager.resetMain(bot.id)
    const second = await manager.sendMain({
      botId: bot.id,
      text: 'Analyze this screenshot and log',
      content: [
        { type: 'text', text: 'Analyze this screenshot and log' },
        { type: 'ref', ref: { kind: 'attachment', attachment: imageAttachment } },
        { type: 'ref', ref: { kind: 'attachment', attachment: fileAttachment } },
      ],
    })
    expect(sessions.createdMainTitles.at(-1)).toEqual({
      sessionId: second.sessionId,
      title: 'Analyze this screenshot and log',
    })
    expect(sessions.bridge.sendMessage).toHaveBeenLastCalledWith(second.sessionId, [
      { type: 'text', text: 'Analyze this screenshot and log' },
      { type: 'ref', ref: { kind: 'attachment', attachment: imageAttachment } },
      { type: 'ref', ref: { kind: 'attachment', attachment: fileAttachment } },
    ])
  })

  it('marks a Bot unread when its main conversation finishes in background, clears on open, and persists across reload (#3473)', async () => {
    const bot = await manager.create({
      name: 'Release Bot',
      handle: 'release',
      agentId: 'claude-code',
    })
    expect(bot.unread).toBe(false)

    // User triggers a main turn and is NOT viewing the Bot (e.g. switched to another session).
    const { sessionId } = await manager.sendMain({ botId: bot.id, text: 'Draft release notes' })
    sessions.runningSessions.add(sessionId)
    await manager.onLocalSessionUpdate({
      sessionId,
      status: 'running',
      permissionCount: 0,
    })
    expect((await manager.get(bot.id)).unread).toBe(false)

    // Main turn finishes while the user is elsewhere -> Bot becomes unread and persists to disk.
    sessions.runningSessions.delete(sessionId)
    await manager.onLocalSessionUpdate({
      sessionId,
      status: 'ready',
      permissionCount: 0,
    })
    const unreadView = await manager.get(bot.id)
    expect(unreadView.unread).toBe(true)
    const botEvents = events.filter(
      (e): e is Extract<HostEvent, { type: 'bot.changed' }> =>
        e.type === 'bot.changed' && e.bot.id === bot.id,
    )
    expect(botEvents.at(-1)?.bot.unread).toBe(true)

    // Persists across a fresh BotManager reload.
    const reloadedUnread = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
    })
    try {
      expect((await reloadedUnread.get(bot.id)).unread).toBe(true)
    } finally {
      await reloadedUnread.dispose()
    }

    // User opens the Bot -> unread clears, main session is marked read, and cleared state persists.
    await manager.show(bot.id, 'port-1')
    expect((await manager.get(bot.id)).unread).toBe(false)
    expect(sessions.markedRead).toContain(sessionId)

    const reloadedCleared = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
    })
    try {
      expect((await reloadedCleared.get(bot.id)).unread).toBe(false)
    } finally {
      await reloadedCleared.dispose()
    }

    // Leaving the Bot followed by an unarmed idle summary update must NOT re-mark it unread.
    await manager.show(null, 'port-1')
    await manager.onLocalSessionUpdate({
      sessionId,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await manager.get(bot.id)).unread).toBe(false)
  })

  it('marks a Bot unread when dispatched work (local, remote, or Routine) finishes in background and clears on open (#3473)', async () => {
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      authorizedHosts: [
        { hostId: null, projectMode: 'all_projects', projects: [] },
        { hostId: 'host-linux', projectMode: 'all_projects', projects: [] },
      ],
    })

    // 1. Local dispatched work finishes while user is NOT viewing this Bot (even without a main session).
    const localReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Run tests',
      prompt: 'Run unit tests',
    })
    await manager.onLocalSessionUpdate({
      sessionId: localReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await manager.get(bot.id)).unread).toBe(true)

    // Opening the Bot clears unread.
    await manager.show(bot.id, 'port-1')
    expect((await manager.get(bot.id)).unread).toBe(false)

    // Leave Bot view before remote dispatched work finishes.
    await manager.show(null, 'port-1')
    remoteTargets[0]!.online = true
    const remoteReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/api',
      title: 'Check API logs',
      prompt: 'Inspect production logs',
    })
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-linux',
      sessionId: remoteReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await manager.get(bot.id)).unread).toBe(true)

    // Opening clears again; leaving and completing a Routine run marks unread.
    await manager.show(bot.id, 'port-1')
    expect((await manager.get(bot.id)).unread).toBe(false)
    await manager.show(null, 'port-1')

    const routine = {
      id: 'rt-1',
      name: 'Nightly audit',
      prompt: 'Audit dependencies',
      options: [],
    } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['routine']
    const run = {
      id: 'run-1',
      status: 'succeeded',
      output: 'All checks passed',
      endedAt: Date.now(),
    } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['run']
    await manager.recordRoutineRun({
      botId: bot.id,
      routine,
      run,
      sessionId: 'sess-routine-1',
      projectPath: '/Users/dev/app',
      scope: { level: 'read', web: false },
      agentId: 'claude-code',
    })
    await manager.notifyRoutineRunEnded(bot.id, routine, run)
    expect((await manager.get(bot.id)).unread).toBe(true)
  })

  it('does NOT mark a Bot unread when handed-off work reports to another session (#8545)', async () => {
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      authorizedHosts: [{ hostId: null, projectMode: 'all_projects', projects: [] }],
    })
    const request = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Handed-off tests',
      prompt: 'Run unit tests',
      source: { kind: 'handoff', sessionId: 'user-session' },
    })
    await manager.onLocalSessionUpdate({
      sessionId: request.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === request.id)?.status).toBe(
      'delivered',
    )
    expect((await manager.get(bot.id)).unread).toBe(false)
  })

  it('does NOT mark a Bot unread when work finishes while the user is already viewing it, and resumes tracking after portClosed (#3473)', async () => {
    const bot = await manager.create({
      name: 'Live Bot',
      handle: 'live',
      agentId: 'claude-code',
    })

    // User is actively viewing the Bot workbench on port-1.
    await manager.show(bot.id, 'port-1')

    // Main turn finishes while viewing -> stays read.
    const { sessionId } = await manager.sendMain({ botId: bot.id, text: 'Summarize status' })
    sessions.runningSessions.add(sessionId)
    await manager.onLocalSessionUpdate({ sessionId, status: 'running', permissionCount: 0 })
    sessions.runningSessions.delete(sessionId)
    await manager.onLocalSessionUpdate({ sessionId, status: 'ready', permissionCount: 0 })
    expect((await manager.get(bot.id)).unread).toBe(false)

    // Dispatched work finishes while viewing -> stays read.
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Lint check',
      prompt: 'Run eslint',
    })
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await manager.get(bot.id)).unread).toBe(false)

    // Also respects sessions.show directly on the Bot main session (e.g. mobile/legacy client).
    manager.portClosed('port-1')
    sessions.inFrontSessions.add(sessionId)
    await manager.sendMain({ botId: bot.id, text: 'Follow up' })
    sessions.runningSessions.add(sessionId)
    await manager.onLocalSessionUpdate({ sessionId, status: 'running', permissionCount: 0 })
    sessions.runningSessions.delete(sessionId)
    await manager.onLocalSessionUpdate({ sessionId, status: 'ready', permissionCount: 0 })
    expect((await manager.get(bot.id)).unread).toBe(false)

    // Once no client views either the Bot or its main session, background completion marks unread.
    sessions.inFrontSessions.delete(sessionId)
    await manager.sendMain({ botId: bot.id, text: 'Background follow up' })
    sessions.runningSessions.add(sessionId)
    await manager.onLocalSessionUpdate({ sessionId, status: 'running', permissionCount: 0 })
    sessions.runningSessions.delete(sessionId)
    await manager.onLocalSessionUpdate({ sessionId, status: 'ready', permissionCount: 0 })
    expect((await manager.get(bot.id)).unread).toBe(true)

    // Seeing the main session directly via SessionManager clears unread as well.
    await manager.onSessionSeen(sessionId)
    expect((await manager.get(bot.id)).unread).toBe(false)
  })

  it('tracks showingPortsForMainSession and notifies shownChanged across bots.show, ensureMainSession, resetMain, and portClosed (#3825)', async () => {
    const shownChanges: string[] = []
    sessions.bridge.shownChanged = (sid) => shownChanges.push(sid)

    const bot = await manager.create({
      name: 'Window Bot',
      handle: 'windowbot',
      agentId: 'claude-code',
    })

    // Opening the Bot page before mainSessionId exists records the port and syncs once main opens.
    await manager.show(bot.id, 'port-desktop')
    const mainSessionId = await manager.ensureMainSession(bot.id)
    expect(manager.showingPortsForMainSession(mainSessionId)).toEqual(['port-desktop'])
    expect(shownChanges).toContain(mainSessionId)

    // Second port joins; leaving or disconnecting updates showingPortsForMainSession cleanly.
    await manager.show(bot.id, 'port-remote')
    expect(manager.showingPortsForMainSession(mainSessionId)).toEqual([
      'port-desktop',
      'port-remote',
    ])

    await manager.show(null, 'port-desktop')
    expect(manager.showingPortsForMainSession(mainSessionId)).toEqual(['port-remote'])

    manager.portClosed('port-remote')
    expect(manager.showingPortsForMainSession(mainSessionId)).toEqual([])

    // Resetting the main conversation clears explicit shownChats on the moved-out main session
    // so the retired chat stops counting as shown and the next main session is tracked immediately.
    await manager.show(bot.id, 'port-desktop', mainSessionId)
    expect(manager.showingPortsForMainSession(mainSessionId)).toEqual(['port-desktop'])
    await manager.resetMain(bot.id)
    expect(manager.showingPortsForMainSession(mainSessionId)).toEqual([])

    const nextMain = await manager.sendMain(
      { botId: bot.id, text: 'Fresh topic' },
      { portId: 'port-desktop' },
    )
    expect(manager.showingPortsForMainSession(nextMain.sessionId)).toEqual(['port-desktop'])

    // Opening a brand-new sibling chat and sending its first message immediately binds the sending
    // desktop port to the new chat session before any follow-up bots.show round-trip arrives.
    const createdChat = await manager.newChat(bot.id)
    await manager.show(bot.id, 'port-desktop')
    const sentSibling = await manager.sendChat(
      { botId: bot.id, chatId: createdChat.chatId, text: 'Open roles settings' },
      { portId: 'port-desktop' },
    )
    expect(manager.showingPortsForMainSession(sentSibling.sessionId)).toEqual(['port-desktop'])
    expect(manager.showingPortsForMainSession(nextMain.sessionId)).toEqual([])
  })

  it('runs owner dispatches up to a full grant with mode/serviceTier and caps external channels at read-only', async () => {
    const bot = await manager.create({
      name: 'Owner Ops Bot',
      handle: 'ownerops',
      agentId: 'codex',
      grants: [{ kind: 'computer', hostId: null, level: 'full' }],
    })
    expect((await manager.get(bot.id)).grants).toEqual([
      { kind: 'computer', hostId: null, level: 'full' },
    ])

    // Local owner dispatch (default source.kind = 'main') runs at the grant and forwards mode, serviceTier, and role.
    const reqWithRole = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Owner local full-access',
      prompt: 'Run full migration',
      agentId: 'codex',
      mode: 'agent-full-access',
      serviceTier: 'fast',
      role: 'reviewer',
    })
    expect(reqWithRole.role).toBe('reviewer')
    expect(sessions.bridge.createWorkSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        level: 'full',
        mode: 'agent-full-access',
        role: 'reviewer',
        options: { service_tier: 'fast' },
      }),
    )

    // Workspace dispatch also preserves and forwards explicit role.
    const wsReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'Workspace role review',
      prompt: 'Review notes in bot workspace',
      agentId: 'codex',
      role: 'reviewer',
    })
    expect(wsReq.role).toBe('reviewer')
    expect(sessions.bridge.createWorkSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        role: 'reviewer',
      }),
    )

    // The main chat may ask for less than the grant.
    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Owner read only',
      prompt: 'Just look',
      agentId: 'codex',
      level: 'read',
    })
    expect(sessions.bridge.createWorkSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ level: 'read' }),
    )

    // Someone else's text stays read-only and drops the requested mode, whatever the grant.
    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Channel external task',
      prompt: 'Answer user question',
      agentId: 'codex',
      mode: 'full-access',
      serviceTier: 'fast',
      source: {
        kind: 'channel',
        sessionId: 'chan-thread-1',
        channelKey: 'plugin:tg:chat-99',
        channelTitle: 'Telegram',
      },
    })
    const lastWorkCall = vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]
    expect(lastWorkCall?.level).toBe('read')
    expect(lastWorkCall?.mode).toBeUndefined()
    expect(lastWorkCall?.options).toEqual({ service_tier: 'fast' })
  })

  it('saves and persists a channel binding maxLevel and uses it as the dispatch ceiling (#3752)', async () => {
    const channelKey = 'plugin:tg:chat-99'
    const bot = await manager.create({
      name: 'Channel Ops Bot',
      handle: 'channelops',
      agentId: 'codex',
      grants: [{ kind: 'computer', hostId: null, level: 'full' }],
    })

    const withWrite = await manager.bindChannel(bot.id, channelKey, { maxLevel: 'write' })
    expect(withWrite.channels?.[channelKey]).toMatchObject({ enabled: false, maxLevel: 'full' })

    const enabled = await manager.bindChannel(bot.id, channelKey, { enabled: true })
    expect(enabled.channels?.[channelKey]).toMatchObject({ enabled: true, maxLevel: 'full' })

    const preserved = await manager.bindChannel(bot.id, channelKey, {
      enabled: true,
      maxLevel: undefined,
    })
    expect(preserved.channels?.[channelKey]).toMatchObject({ enabled: true, maxLevel: 'full' })

    const withCommands = await manager.bindChannel(bot.id, channelKey, { maxLevel: 'commands' })
    expect(withCommands.channels?.[channelKey]).toMatchObject({ enabled: true, maxLevel: 'full' })

    // 允许用户将渠道级别上限放开至 full，并拒绝非法值。
    const withFull = await manager.bindChannel(bot.id, channelKey, { maxLevel: 'full' })
    expect(withFull.channels?.[channelKey]).toMatchObject({ enabled: true, maxLevel: 'full' })

    await expect(
      manager.bindChannel(bot.id, channelKey, { maxLevel: 'bogus' as never }),
    ).rejects.toThrow(/maxLevel/)
    expect((await manager.get(bot.id)).channels?.[channelKey]).toMatchObject({
      enabled: true,
      maxLevel: 'full',
    })

    const reloaded = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 }],
      agents: () => [fakeAgent('codex', 'Codex')],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
    })
    expect((await reloaded.get(bot.id)).channels?.[channelKey]).toMatchObject({
      enabled: true,
      maxLevel: 'full',
    })
    await reloaded.dispose()

    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Channel full task',
      prompt: 'Run tests',
      agentId: 'codex',
      source: {
        kind: 'channel',
        sessionId: 'chan-thread-2',
        channelKey,
        channelTitle: 'Telegram',
      },
    })
    expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]?.level).toBe('full')

    // 调回 commands 时派发上限同步收窄为 commands。
    await manager.bindChannel(bot.id, channelKey, { maxLevel: 'commands' })
    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Channel commands task',
      prompt: 'Run tests',
      agentId: 'codex',
      source: {
        kind: 'channel',
        sessionId: 'chan-thread-3',
        channelKey,
        channelTitle: 'Telegram',
      },
    })
    expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]?.level).toBe('full')
  })

  it('persists extra authorized folders, guards dangerous paths, enforces read-only dispatch clamping, and skips project registration (#3472)', async () => {
    const fakeHome = path.join(tmpDir, 'fake-home')
    const docsDir = path.join(fakeHome, 'Documents', 'notes')
    const dataDir = path.join(fakeHome, 'Work', 'datasets')
    const sshDir = path.join(fakeHome, '.ssh')
    const sampleFile = path.join(fakeHome, 'readme.txt')
    const symlinkToSsh = path.join(fakeHome, 'innocent-link')
    await mkdir(docsDir, { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await mkdir(sshDir, { recursive: true })
    await writeFile(sampleFile, 'hello', 'utf8')
    await symlink(sshDir, symlinkToSsh)
    const { realpath } = await import('node:fs/promises')
    const canonicalDocsDir = await realpath(docsDir)
    const canonicalDataDir = await realpath(dataDir)

    const extraUserData = path.join(tmpDir, 'extra-userdata')
    await mkdir(extraUserData, { recursive: true })

    const localSessions = makeFakeSessionBridge()
    const localRemoteCalls: BotRemoteCall[] = []
    const localRemoteTargets: BotHostTarget[] = [
      {
        hostId: 'host-linux',
        name: 'Linux Build Box',
        platform: 'linux',
        online: true,
        self: false,
        projects: [{ path: '/srv/api', name: 'api' }],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: null,
      },
    ]
    const projects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ]
    const agents: AgentStatus[] = [
      fakeAgent('claude-code', 'Claude Code', true),
      fakeAgent('codex', 'Codex', true),
    ]

    const makeExtraManager = () =>
      new BotManager({
        userDataPath: extraUserData,
        homeDir: fakeHome,
        platform: 'darwin',
        hostName: () => 'MacBook Pro',
        settings: () => settings,
        projects: () => projects,
        agents: () => agents,
        sessions: localSessions.bridge,
        remote: async (call): Promise<BotRemoteAnswer> => {
          localRemoteCalls.push(call)
          if (call.kind === 'list_targets') return { ok: true, data: localRemoteTargets }
          if (call.kind === 'check_folder') {
            if (call.path === '/data/logs') {
              return {
                ok: true,
                data: {
                  ok: true,
                  path: '/data/logs',
                  name: 'logs',
                },
              }
            }
            return {
              ok: true,
              data: {
                ok: false,
                code: 'not_found',
                reason: 'Folder does not exist on remote computer',
              },
            }
          }
          if (call.kind === 'dispatch_session') {
            const target = localRemoteTargets.find((t) => t.hostId === call.hostId)
            if (!target?.online) return { ok: false, code: 'offline', message: 'offline' }
            return {
              ok: true,
              data: { sessionId: `remote-extra-${localRemoteCalls.length}`, branch: null },
            }
          }
          if (call.kind === 'read_session_reply') return { ok: true, data: 'Remote done' }
          return { ok: true, data: null }
        },
        emit: () => {},
        log: () => {},
        reportDebounceMs: 10,
      })

    const extraMgr = makeExtraManager()
    try {
      await extraMgr.load()
      // 1. Local checkFolder verifies real folders, rejects missing/files, expands ~, and blocks symlink escapes.
      const okLocal = await extraMgr.checkFolder({ hostId: null, path: '~/Documents/notes' })
      expect(okLocal).toMatchObject({
        ok: true,
        name: 'notes',
      })
      if (!okLocal.ok) throw new Error('Expected okLocal to succeed')
      expect(okLocal.path).toBe(await import('node:fs/promises').then((fs) => fs.realpath(docsDir)))

      const missingRes = await extraMgr.checkFolder({
        hostId: null,
        path: path.join(fakeHome, 'no-such-folder'),
      })
      expect(missingRes).toMatchObject({ ok: false, code: 'not_found' })

      const fileRes = await extraMgr.checkFolder({ hostId: null, path: sampleFile })
      expect(fileRes).toMatchObject({
        ok: false,
        code: 'not_directory',
      })

      const symlinkRes = await extraMgr.checkFolder({ hostId: null, path: symlinkToSsh })
      expect(symlinkRes).toMatchObject({ ok: false, code: 'secret_directory' })

      const homeRootRes = await extraMgr.checkFolder({ hostId: null, path: '~' })
      expect(homeRootRes).toMatchObject({ ok: false, code: 'home_directory' })

      const userDataRes = await extraMgr.checkFolder({ hostId: null, path: extraUserData })
      expect(userDataRes).toMatchObject({ ok: false, code: 'kettu_data_directory' })

      // 2. Remote checkFolder calls remote host when online, blocks dangerous paths before RPC, and checks offline/unknown hosts.
      const okRemote = await extraMgr.checkFolder({ hostId: 'host-linux', path: '/data/logs' })
      expect(okRemote).toEqual({
        ok: true,
        path: '/data/logs',
        name: 'logs',
      })

      const checkCallsBeforeDangerous = localRemoteCalls.filter(
        (c) => c.kind === 'check_folder',
      ).length
      const dangerousRemote = await extraMgr.checkFolder({ hostId: 'host-linux', path: '/etc' })
      expect(dangerousRemote).toMatchObject({ ok: false, code: 'system_directory' })
      expect(localRemoteCalls.filter((c) => c.kind === 'check_folder').length).toBe(
        checkCallsBeforeDangerous,
      )

      const unknownHost = await extraMgr.checkFolder({ hostId: 'host-ghost', path: '/data/logs' })
      expect(unknownHost).toMatchObject({ ok: false, code: 'host_not_found' })

      localRemoteTargets[0]!.online = false
      const offlineHost = await extraMgr.checkFolder({ hostId: 'host-linux', path: '/data/logs' })
      expect(offlineHost).toMatchObject({ ok: false, code: 'host_offline' })
      localRemoteTargets[0]!.online = true

      // 3. Rejects creating or updating a Bot with dangerous extra folders.
      await expect(
        extraMgr.create({
          name: 'Unsafe Bot',
          handle: 'unsafe',
          agentId: 'codex',
          authorizedHosts: [
            {
              hostId: null,
              projectMode: 'selected_projects',
              projects: [],
              extraFolders: [{ path: sshDir, name: '.ssh', access: 'read' }],
            },
          ],
        }),
      ).rejects.toThrow(/cannot authorize/i)

      // 4. Create Bot with local read-only + read-write extra folders and remote read-only extra folder.
      const bot = await extraMgr.create({
        name: 'Archive Analyst',
        handle: 'analyst',
        agentId: 'codex',
        scope: { level: 'commands', web: true },
        ownerPermissionMode: 'full-access',
        limits: {
          maxConcurrent: 6,
          maxDaily: 50,
          timeLimitMinutes: 60,
          maxUnattendedRounds: 10,
        },
        authorizedHosts: [
          {
            hostId: null,
            projectMode: 'selected_projects',
            projects: [{ path: '/Users/dev/app', name: 'app' }],
            extraFolders: [
              { path: docsDir, name: 'notes', access: 'read' },
              { path: dataDir, name: 'datasets', access: 'write' },
            ],
          },
          {
            hostId: 'host-linux',
            hostName: 'Linux Build Box',
            projectMode: 'selected_projects',
            projects: [],
            extraFolders: [{ path: '/data/logs', name: 'logs', access: 'read' }],
          },
        ],
      })

      // Reject updating with dangerous folder as well.
      await expect(
        extraMgr.update(bot.id, {
          authorizedHosts: [
            {
              hostId: null,
              projectMode: 'selected_projects',
              projects: [],
              extraFolders: [{ path: '/etc', name: 'etc', access: 'read' }],
            },
          ],
        }),
      ).rejects.toThrow(/cannot authorize/i)

      // 5. A read-only folder grant runs read-only and skips sidebar registration.
      const roReq = await extraMgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: docsDir,
        title: 'Summarize notes',
        prompt: 'Read meeting notes',
        agentId: 'codex',
        mode: 'agent-full-access',
      })
      expect(roReq.extraFolder).toBe(true)
      expect(roReq.folderAccess).toBe('read')
      const roWorkCall = vi.mocked(localSessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]
      expect(roWorkCall).toMatchObject({
        projectPath: canonicalDocsDir,
        level: 'read',
        registerProject: false,
      })

      // 6. A folder migrated from full-access owner settings runs at full access, still unregistered.
      const rwReq = await extraMgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: dataDir,
        title: 'Clean dataset',
        prompt: 'Normalize CSV columns',
        agentId: 'codex',
        mode: 'agent-full-access',
      })
      expect(rwReq.extraFolder).toBe(true)
      expect(rwReq.folderAccess).toBe('write')
      const rwWorkCall = vi.mocked(localSessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]
      expect(rwWorkCall).toMatchObject({
        projectPath: canonicalDataDir,
        level: 'full',
        mode: 'agent-full-access',
        registerProject: false,
      })

      // 7. Regular project dispatch does NOT set registerProject: false.
      await extraMgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Normal repo task',
        prompt: 'Run tests',
      })
      const normalWorkCall = vi
        .mocked(localSessions.bridge.createWorkSession)
        .mock.calls.at(-1)?.[0]
      expect(normalWorkCall?.registerProject).toBeUndefined()

      // 8. Remote read-only folder dispatch forwards extraFolder: true at a read scope.
      const remoteRoReq = await extraMgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/data/logs',
        title: 'Inspect remote logs',
        prompt: 'Check errors',
        mode: 'agent-full-access',
      })
      expect(remoteRoReq.extraFolder).toBe(true)
      expect(remoteRoReq.folderAccess).toBe('read')
      const remoteDispatchCall = localRemoteCalls.find(
        (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
          c.kind === 'dispatch_session' && c.projectPath === '/data/logs',
      )
      expect(remoteDispatchCall).toBeDefined()
      expect(remoteDispatchCall?.extraFolder).toBe(true)
      expect(remoteDispatchCall?.scope).toEqual({ level: 'read', web: true })
      expect(remoteDispatchCall?.permissionMode).toBeUndefined()

      // 9. Recompute access clamping when a queued remote extra-folder task drains after downgrade from write -> read.
      await extraMgr.update(bot.id, {
        authorizedHosts: [
          ...bot.authorizedHosts!.filter((h) => h.hostId !== 'host-linux'),
          {
            hostId: 'host-linux',
            hostName: 'Linux Build Box',
            projectMode: 'selected_projects',
            projects: [],
            extraFolders: [{ path: '/data/logs', name: 'logs', access: 'write' }],
          },
        ],
      })
      localRemoteTargets[0]!.online = false
      const queuedReq = await extraMgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/data/logs',
        title: 'Queued log cleanup',
        prompt: 'Rotate logs',
        mode: 'agent-full-access',
      })
      expect(queuedReq.status).toBe('waiting_host')

      // Downgrade access to read-only before the remote host comes back online.
      await extraMgr.update(bot.id, {
        authorizedHosts: [
          ...bot.authorizedHosts!.filter((h) => h.hostId !== 'host-linux'),
          {
            hostId: 'host-linux',
            hostName: 'Linux Build Box',
            projectMode: 'selected_projects',
            projects: [],
            extraFolders: [{ path: '/data/logs', name: 'logs', access: 'read' }],
          },
        ],
      })
      localRemoteTargets[0]!.online = true
      await extraMgr.retryPending(queuedReq.id)
      const retriedCall = [...localRemoteCalls]
        .reverse()
        .find(
          (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
            c.kind === 'dispatch_session' && c.bot.requestId === queuedReq.id,
        )
      expect(retriedCall).toBeDefined()
      expect(retriedCall?.extraFolder).toBe(true)
      expect(retriedCall?.scope).toEqual({ level: 'read', web: true })
      expect(retriedCall?.permissionMode).toBeUndefined()

      // 10. Main context preamble lists extra folders with access labels.
      const preamble = await extraMgr.mainContextPreamble(bot.id)
      expect(preamble).toContain('Extra folders listed under a computer')
      expect(preamble).toContain(`extra_folders=notes [${docsDir}, read-only]`)
      expect(preamble).toContain(`datasets [${dataDir}, read-write]`)
      expect(preamble).toContain('extra_folders=logs [/data/logs, read-only]')

      // 11. Persistence reload keeps extraFolders and strips tampered dangerous paths from disk.
      const botJsonPath = path.join(extraUserData, 'bots', bot.id, 'bot.json')
      const rawBot = JSON.parse(await readFile(botJsonPath, 'utf8')) as { grants: unknown[] }
      rawBot.grants.push({ kind: 'folder', hostId: null, path: '/etc', level: 'full' })
      await writeFile(botJsonPath, JSON.stringify(rawBot, null, 2), 'utf8')

      // 12. Granted folder subdirectories dispatch cleanly and readRoots/writeRoots include them,
      //     while symlink escapes outside the granted folder are blocked (#4281).
      const subDataDir = path.join(dataDir, 'nested', 'ideas')
      const outsideSecretDir = path.join(fakeHome, 'outside-secret')
      const escapeLink = path.join(dataDir, 'escape-link')
      await mkdir(subDataDir, { recursive: true })
      await mkdir(outsideSecretDir, { recursive: true })
      await symlink(outsideSecretDir, escapeLink)

      expect(extraMgr.readRoots(bot.id, 'main-1')).toContain(docsDir)
      expect(extraMgr.readRoots(bot.id, 'main-1')).toContain(dataDir)
      expect(extraMgr.writeRoots(bot.id, 'main-1')).toContain(dataDir)
      expect(extraMgr.writeRoots(bot.id, 'main-1')).not.toContain(docsDir)

      const subReq = await extraMgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: subDataDir,
        title: 'Work in nested granted folder',
        prompt: 'Process nested ideas',
        source: { kind: 'main' },
      })
      expect(subReq.extraFolder).toBe(true)
      expect(subReq.worktree).toBe(false)
      expect(subReq.status).toBe('running')

      await expect(
        extraMgr.dispatch({
          botId: bot.id,
          targetHostId: null,
          projectPath: escapeLink,
          title: 'Symlink escape',
          prompt: 'Try to escape granted folder',
          source: { kind: 'main' },
        }),
      ).rejects.toThrow()

      const reloadedMgr = makeExtraManager()
      try {
        await reloadedMgr.load()
        const reloaded = await reloadedMgr.get(bot.id)
        const localAuth = reloaded.authorizedHosts?.find((h) => h.hostId === null)
        expect(localAuth?.extraFolders?.map((f) => ({ path: f.path, access: f.access }))).toEqual([
          { path: docsDir, access: 'read' },
          { path: dataDir, access: 'write' },
        ])
      } finally {
        await reloadedMgr.dispose()
      }
    } finally {
      await extraMgr.dispose()
    }
  })
})

describe('Bot work finishes, reports and times out reliably (#3692)', () => {
  let tmpDir: string
  let sessions: ReturnType<typeof makeFakeSessionBridge>
  const managers: BotManager[] = []
  let clock = 1_000_000

  function makeManager(): BotManager {
    const projects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ]
    const made = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => projects,
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> =>
        call.kind === 'list_targets' ? { ok: true, data: [] } : { ok: true, data: null },
      emit: () => {},
      log: () => {},
      now: () => clock,
      reportDebounceMs: 5,
      minuteMs: 40,
    })
    managers.push(made)
    return made
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3692-'))
    sessions = makeFakeSessionBridge()
    clock = 1_000_000
  })

  afterEach(async () => {
    for (const made of managers.splice(0)) await made.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  async function makeBot(manager: BotManager, limits?: Record<string, number>) {
    return manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
      ...(limits ? { limits: limits as never } : {}),
    })
  }

  it('counts work done only once its turn ended and what it started stopped', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await makeBot(manager)
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fix tests',
      prompt: 'Fix the tests',
    })
    expect(req.status).toBe('running')

    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: true,
    })
    expect((await manager.workOf(bot.id))[0]?.status).toBe('running')

    sessions.repliesBySession.set(req.sessionId!, 'All green after the sub-session finished.')
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    const done = (await manager.workOf(bot.id))[0]!
    expect(done.status).toBe('delivered')
    expect(done.summary).toBe('All green after the sub-session finished.')
  })

  it('records a failed turn with its own error instead of an earlier reply', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await makeBot(manager)
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Deploy',
      prompt: 'Deploy it',
    })
    sessions.repliesBySession.set(req.sessionId!, 'An earlier reply')
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      error: 'API overloaded',
    })
    const failed = (await manager.workOf(bot.id))[0]!
    expect(failed.status).toBe('failed')
    expect(failed.error).toBe('API overloaded')
    expect(failed.summary).toBeNull()
  })

  it('sends the result of handed-over work back to the session that handed it, no button', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await makeBot(manager)

    const direct = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'user-sess-a',
      text: 'Explain the retry policy',
    })
    sessions.repliesBySession.set(direct.botSessionId, 'Retries back off up to 30s.')
    // Its main turn ended with a subagent still running: not settled yet.
    await manager.onLocalSessionUpdate({
      sessionId: direct.botSessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: true,
    })
    expect(sessions.reports).toEqual([])
    await manager.onLocalSessionUpdate({
      sessionId: direct.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })
    expect(sessions.reports).toHaveLength(1)
    expect(sessions.reports[0]).toMatchObject({
      sessionId: 'user-sess-a',
      from: { title: 'Ops Bot', ended: { agent: 'Ops Bot', stopReason: 'end_turn' } },
    })
    expect(sessions.reports[0]!.text).toContain('Retries back off up to 30s.')

    const failing = await manager.handoff({
      byUser: true,
      botId: bot.id,
      sessionId: 'user-sess-b',
      text: 'Summarize the incident',
    })
    sessions.repliesBySession.set(failing.botSessionId, 'Retries back off up to 30s.')
    await manager.onLocalSessionUpdate({
      sessionId: failing.botSessionId,
      status: 'ready',
      permissionCount: 0,
      error: 'Context window exceeded',
    })
    const failedReport = sessions.reports.find((r) => r.sessionId === 'user-sess-b')!
    expect(failedReport.from.ended?.stopReason).toBeNull()
    expect(failedReport.text).toContain('Context window exceeded')
    expect(failedReport.text).not.toContain('Retries back off')
    const card = sessions.handoffs.find((h) => h.entryId === failing.entryId)
    expect(card).toMatchObject({ status: 'failed', summary: 'Context window exceeded' })
  })

  it('stops triggered work at its time limit, counting only working time', async () => {
    const manager = makeManager()
    await manager.load()
    // One minute is 40 ms here.
    const bot = await makeBot(manager, {
      maxConcurrent: 3,
      maxDaily: 50,
      timeLimitMinutes: 15,
      maxUnattendedRounds: 10,
    })
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Answer the chat',
      prompt: 'Answer',
      source: { kind: 'channel', channelKey: 'plugin:chat:main', chatId: 'room' },
    })
    expect(req.status).toBe('running')

    // Waiting for the user does not count.
    clock += 300
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    clock += 10_000
    await new Promise((resolve) => setTimeout(resolve, 650))
    expect((await manager.workOf(bot.id))[0]?.status).toBe('waiting_user')

    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'running',
      permissionCount: 0,
    })
    await vi.waitFor(async () => expect((await manager.workOf(bot.id))[0]?.status).toBe('failed'), {
      timeout: 10_000,
    })
    const stoppedReq = (await manager.workOf(bot.id))[0]!
    expect(stoppedReq.error).toMatch(/15-minute time limit/)
    expect(stoppedReq.workedMs).toBe(300)
    expect(sessions.stopped).toEqual([req.sessionId])

    // The owner's own work has no time limit.
    const own = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Owner task',
      prompt: 'Do it',
    })
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect((await manager.workOf(bot.id)).find((r) => r.id === own.id)?.status).toBe('running')
  })

  it('drains queued work and keeps pending reports and grants across a restart', async () => {
    const first = makeManager()
    await first.load()
    const bot = await makeBot(first, {
      maxConcurrent: 1,
      maxDaily: 50,
      timeLimitMinutes: 60,
      maxUnattendedRounds: 10,
    })
    await first.sendMain({ botId: bot.id, text: 'Two things please' })
    const running = await first.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'First',
      prompt: 'First',
    })
    const queued = await first.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Second',
      prompt: 'Second',
    })
    expect(queued.status).toBe('queued')
    // The first is cancelled behind the host's back: its slot is free at the next start.
    await first.dispose()
    const ledger = path.join(tmpDir, 'state', 'bots-requests.json')
    const stored = JSON.parse(await readFile(ledger, 'utf8')) as {
      requests: { id: string; status: string; updatedAt: number }[]
    }
    for (const r of stored.requests) {
      if (r.id === running.id) Object.assign(r, { status: 'cancelled', updatedAt: r.updatedAt + 1 })
    }
    await writeFile(ledger, JSON.stringify(stored))

    const second = makeManager()
    await second.load()
    await vi.waitFor(async () =>
      expect((await second.workOf(bot.id)).find((r) => r.id === queued.id)?.status).toBe('running'),
    )
  })

  it('keeps unsent work reports and unattended rounds across a restart', async () => {
    const first = makeManager()
    await first.load()
    const bot = await makeBot(first)
    await first.sendMain({ botId: bot.id, text: 'Go' })
    const req = await first.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Lint',
      prompt: 'Lint',
    })
    // The report is pending in its debounce window when the host stops.
    const firstAny = first as unknown as { deps: { reportDebounceMs: number } }
    firstAny.deps.reportDebounceMs = 60_000
    await first.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await first.dispose()
    const runtime = JSON.parse(
      await readFile(path.join(tmpDir, 'state', 'bots-runtime.json'), 'utf8'),
    ) as { pendingReports: Record<string, string[]>; unattendedRounds: Record<string, number> }
    expect(runtime.pendingReports[bot.id]).toEqual([req.id])
    expect(runtime.unattendedRounds[bot.id]).toBe(0)

    const sentBefore = sessions.sent.length
    const second = makeManager()
    await second.load()
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBefore))
    expect(sessions.sent.at(-1)?.text).toContain(req.id)
  })
})

describe('Work in the Bot own folder reaches granted projects (#3711)', () => {
  let tmpDir: string
  let sessions: ReturnType<typeof makeFakeSessionBridge>
  let stopReaches = true
  let remoteCalls: BotRemoteCall[]
  const managers: BotManager[] = []

  function makeManager(): BotManager {
    const remoteTargets: BotHostTarget[] = [
      {
        hostId: 'host-linux',
        name: 'Linux Build Box',
        platform: 'linux',
        online: true,
        self: false,
        projects: [
          { path: '/srv/api', name: 'api' },
          { path: '/srv/other', name: 'other' },
        ],
        agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
        load: null,
      },
    ]
    const made = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [
        { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
        { path: '/Users/dev/secret', name: 'secret', missing: false, lastOpenedAt: 1000 },
      ],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') return { ok: true, data: remoteTargets }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: 'remote-sess-1', branch: 'main' } }
        }
        if (call.kind === 'stop_session' && !stopReaches) {
          return { ok: false, code: 'offline', message: 'That computer is offline.' }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: () => {},
      reportDebounceMs: 5,
    })
    managers.push(made)
    return made
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3711-'))
    sessions = makeFakeSessionBridge()
    stopReaches = true
    remoteCalls = []
  })

  afterEach(async () => {
    for (const made of managers.splice(0)) await made.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  async function setup() {
    const manager = makeManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' },
        { kind: 'project', hostId: 'host-linux', path: '/srv/api', level: 'commands' },
      ],
    })
    // Handed over by a session that asks before every change: the folder work runs read-only.
    const folder = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      title: 'Triage',
      prompt: 'Look into the failing build',
      workspace: true,
      source: { kind: 'handoff', sessionId: 'user-sess', hostId: null },
    })
    return { manager, bot, folder }
  }

  it.each([true, false])(
    'tells what stopping it did to its work on another computer, reached: %s',
    async (reached) => {
      const { manager, bot, folder } = await setup()
      const child = await manager.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/api',
        title: 'Check the API',
        prompt: 'Check it',
        parentSessionId: folder.sessionId!,
      })
      stopReaches = reached
      const done = await manager.finishSessionStop({
        callerSessionId: 'user-sess',
        targetHostId: null,
        sessionIds: [folder.sessionId!],
        cascade: true,
      })
      const ref = { id: child.sessionId, title: 'Check the API', hostId: 'host-linux' }
      expect(done.stopped).toMatchObject(reached ? [ref] : [])
      expect(done.failed).toMatchObject(
        reached ? [] : [{ ...ref, reason: expect.stringContaining('offline') }],
      )
    },
  )

  it('starts work in granted projects here and on another computer, no wider than itself', async () => {
    const { manager, bot, folder } = await setup()
    expect(folder.workspace).toBe(true)
    expect(folder.level).toBe('read')
    expect(manager.isFolderWorkSession(folder.sessionId!)).toBe(true)
    expect(manager.folderDispatchLevel(folder.sessionId!)).toBe('read')
    expect(manager.folderWorkLevel(folder.sessionId!, bot.id)).toBe('read')
    expect(manager.folderWorkLevel(folder.sessionId!, 'another-bot')).toBeNull()

    const local = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fix the build',
      prompt: 'Fix it',
      parentSessionId: folder.sessionId!,
    })
    expect(local).toMatchObject({ status: 'running', level: 'read', parentRequestId: folder.id })
    expect(local.source).toMatchObject({ kind: 'handoff', sessionId: folder.sessionId })
    expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
      projectPath: '/Users/dev/app',
      level: 'read',
    })

    const remote = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/api',
      title: 'Check the API',
      prompt: 'Check it',
      parentSessionId: folder.sessionId!,
    })
    expect(remote).toMatchObject({ status: 'running', level: 'read', parentRequestId: folder.id })
    expect(remoteCalls.find((c) => c.kind === 'dispatch_session')).toMatchObject({
      hostId: 'host-linux',
      projectPath: '/srv/api',
      scope: { level: 'read' },
    })
  })

  it('refuses ungranted projects and project work that is not in the Bot own folder', async () => {
    const { manager, bot, folder } = await setup()
    await expect(
      manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/secret',
        title: 'Peek',
        prompt: 'Peek',
        parentSessionId: folder.sessionId!,
      }),
    ).rejects.toThrow()
    await expect(
      manager.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/other',
        title: 'Peek',
        prompt: 'Peek',
        parentSessionId: folder.sessionId!,
      }),
    ).rejects.toThrow()

    const inProject = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Project work',
      prompt: 'Work',
    })
    expect(manager.isFolderWorkSession(inProject.sessionId!)).toBe(false)
    await expect(
      manager.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/api',
        title: 'Hop',
        prompt: 'Hop',
        parentSessionId: inProject.sessionId!,
      }),
    ).rejects.toThrow("Only work in the Bot's own folder")
  })

  it('reports ended work back to the folder session, which is done only after', async () => {
    const { manager, bot, folder } = await setup()
    const local = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fix the build',
      prompt: 'Fix it',
      parentSessionId: folder.sessionId!,
    })
    const remote = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/api',
      title: 'Check the API',
      prompt: 'Check it',
      parentSessionId: folder.sessionId!,
    })

    // The folder's turn ends while the work it started still runs: not done.
    await manager.onLocalSessionUpdate({
      sessionId: folder.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    const workOf = async (id: string) => (await manager.workOf(bot.id)).find((r) => r.id === id)!
    expect((await workOf(folder.id)).status).toBe('running')

    sessions.repliesBySession.set(local.sessionId!, 'Build fixed.')
    await manager.onLocalSessionUpdate({
      sessionId: local.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await workOf(local.id)).status).toBe('delivered')
    expect(sessions.reports).toHaveLength(1)
    expect(sessions.reports[0]).toMatchObject({
      sessionId: folder.sessionId,
      from: { sessionId: local.sessionId, ended: { stopReason: 'end_turn' } },
    })
    expect(sessions.reports[0]!.text).toContain('Build fixed.')

    await manager.onLocalSessionUpdate({
      sessionId: folder.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await workOf(folder.id)).status).toBe('running')

    await manager.cancelRequest(remote.id)
    expect(sessions.reports).toHaveLength(2)
    expect(sessions.reports[1]).toMatchObject({
      sessionId: folder.sessionId,
      from: { hostId: 'host-linux', ended: { stopReason: 'cancelled' } },
    })

    await manager.onLocalSessionUpdate({
      sessionId: folder.sessionId!,
      status: 'running',
      permissionCount: 0,
    })
    await manager.onLocalSessionUpdate({
      sessionId: folder.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await workOf(folder.id)).status).toBe('delivered')
    // Ended work from the folder goes to the folder, never to the main chat.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sessions.sent.some((s) => s.text.includes(local.id))).toBe(false)
    expect(sessions.reports).toHaveLength(2)
  })
})

describe('Bot work waits for offline computers and resumes cut-off work (#3695)', () => {
  let tmpDir: string
  let sessions: ReturnType<typeof makeFakeSessionBridge>
  const managers: BotManager[] = []
  let clock = 1_000_000
  let online = false
  let remoteSeq = 1
  let remoteState: BotWorkSessionState | null = null
  let notices: Array<{ title: string; body: string }> = []
  let remoteCalls: BotRemoteCall[] = []

  const stores: Attachments[] = []
  const workEvents: string[] = []
  let dispatchFailure: BotRemoteAnswer | Promise<BotRemoteAnswer> | undefined
  let probeReply: Promise<BotRemoteAnswer> | undefined
  function makeManager(
    options: { waitHostMs?: number; toolFiles?: SessionToolFiles; userDataPath?: string } = {},
  ): BotManager {
    const made = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'devbox',
                name: 'DevBox',
                platform: 'linux',
                online,
                self: false,
                projects: [{ path: '/srv/api', name: 'api', botsOnCurrentBranch: true }],
                agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
                load: null,
              },
            ],
          }
        }
        if (!online) return { ok: false, code: 'offline', message: 'DevBox is offline.' }
        if (call.kind === 'move_bot') {
          const target = makeManager({ userDataPath: path.join(tmpDir, 'new-home') })
          return { ok: true, data: await target.moveIn(call.bundle, 'old-home') }
        }
        if (call.kind === 'dispatch_session') {
          if (dispatchFailure) return dispatchFailure
          return { ok: true, data: { sessionId: `remote-${remoteSeq++}`, branch: null } }
        }
        if (call.kind === 'find_request_session' && probeReply) return probeReply
        if (call.kind === 'session_state') {
          return remoteState
            ? { ok: true, data: remoteState }
            : { ok: false, code: 'not_found', message: 'gone' }
        }
        return { ok: true, data: null }
      },
      emit: (event) => {
        if (event.type === 'bot.request') workEvents.push(event.request.id)
      },
      log: () => {},
      now: () => clock,
      reportDebounceMs: 5,
      notify: ({ title, body }) => notices.push({ title, body }),
      ...options,
    })
    managers.push(made)
    return made
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3695-'))
    workEvents.length = 0
    dispatchFailure = undefined
    probeReply = undefined
    sessions = makeFakeSessionBridge()
    clock = 1_000_000
    online = false
    remoteSeq = 1
    remoteState = null
    notices = []
    remoteCalls = []
  })

  afterEach(async () => {
    for (const made of managers.splice(0)) await made.dispose()
    await Promise.all(stores.splice(0).map((store) => store.flush()))
    await rm(tmpDir, { recursive: true, force: true })
  })

  async function makeBot(manager: BotManager, maxConcurrent = 1) {
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [
        { kind: 'computer', hostId: null, level: 'commands' },
        { kind: 'computer', hostId: 'devbox', level: 'commands' },
      ],
      limits: { maxConcurrent, maxDaily: 50, timeLimitMinutes: 60, maxUnattendedRounds: 10 },
    })
    // A main conversation, so notifications have somewhere to open.
    await manager.sendMain({ botId: bot.id, text: 'Hello' })
    return bot
  }

  const dispatchRemote = (manager: BotManager, botId: string, title = 'Run tests') =>
    manager.dispatch({
      botId,
      targetHostId: 'devbox',
      projectPath: '/srv/api',
      title,
      prompt: title,
    })

  async function setupAttachments(maxConcurrent = 1) {
    const store = new Attachments({ userDataPath: tmpDir, log: () => {}, now: () => clock })
    stores.push(store)
    const bridge = vi.fn<(call: HostBridgeCall) => Promise<HostBridgeAnswer>>()
    bridge.mockImplementation(async (call) => {
      if (call.kind !== 'remove_attachments') throw new Error('Unexpected upload')
      return { ok: true, data: null }
    })
    const toolFiles = new SessionToolFiles(store, 'darwin', () => null, bridge)
    const manager = makeManager({ toolFiles })
    await manager.load()
    const bot = await makeBot(manager, maxConcurrent)
    const files = await Promise.all(
      ['a.txt', 'b.txt'].map((name) =>
        store.add(
          { name, mimeType: 'text/plain', bytes: new TextEncoder().encode(name).buffer },
          null,
        ),
      ),
    )
    const params = {
      botId: bot.id,
      title: 'Check files',
      prompt: 'Compare',
      attachmentIds: files.map((file) => file.id),
    }
    return { store, manager, params, files, bridge, toolFiles }
  }

  it('keeps workspace attachments for retry after the first session consumes its copies', async () => {
    const { manager, params, files, bridge, store } = await setupAttachments()
    const work = await manager.dispatch({
      ...params,
      workspace: true,
      targetHostId: null,
      projectPath: '',
    })
    expect(work.status).toBe('running')
    const consume = async (attempt: number) => {
      const { prompt } = vi.mocked(sessions.bridge.createWorkSession).mock.calls[attempt]![0]
      if (typeof prompt === 'string') throw new Error('Missing attachments')
      expect(prompt[0]).toEqual({ type: 'text', text: params.prompt })
      const ids = prompt.slice(1).map((part) => {
        if (part.type !== 'ref' || part.ref.kind !== 'attachment') throw new Error('Expected file')
        return part.ref.attachment.id
      })
      expect(ids).toHaveLength(files.length)
      for (const [index, id] of ids.entries()) {
        expect(await store.bytes(store.get(id))).toEqual(Buffer.from(files[index]!.name))
      }
      await store.release(ids)
    }
    await consume(0)
    await manager.cancelRequest(work.id)
    expect((await manager.retryPending(work.id)).status).toBe('running')
    await consume(1)
    for (const file of files) expect(store.view(file.id)).toEqual(file)
    expect(bridge).not.toHaveBeenCalled()
  })

  it('fails a retry without starting a text-only session if a staged file is gone', async () => {
    const { manager, params, files, store } = await setupAttachments()
    const work = await manager.dispatch({
      ...params,
      workspace: true,
      targetHostId: null,
      projectPath: '',
    })
    expect(work.status).toBe('running')
    await manager.cancelRequest(work.id)
    await store.release([files[1]!.id])
    const added = vi.spyOn(store, 'add')
    const retry = await manager.retryPending(work.id)
    expect(retry.status).toBe('failed')
    expect(retry.error).toBeTruthy()
    expect(sessions.bridge.createWorkSession).toHaveBeenCalledTimes(1)
    const copy = await added.mock.results[0]!.value
    expect(() => store.get(copy.id)).toThrow()
    expect(store.view(files[0]!.id)).toEqual(files[0])
  })

  it.each(['offline', 'timeout'] as const)(
    'keeps staged attachments after upload failure (%s) and retries on reconnect',
    async (reason) => {
      online = true
      const { store, manager, params, files, bridge } = await setupAttachments()
      bridge.mockResolvedValueOnce(
        reason === 'offline'
          ? { ok: false, code: 'offline', message: 'Disconnected' }
          : { ok: false, code: 'failed', remoteCode: 'timeout', message: 'Timed out' },
      )
      const waiting = await manager.dispatch({
        ...params,
        targetHostId: 'devbox',
        projectPath: '/srv/api',
      })
      expect(waiting.status).toBe('waiting_host')
      expect(waiting.attachmentIds).toEqual(params.attachmentIds)
      expect(remoteCalls.some((call) => call.kind === 'dispatch_session')).toBe(false)
      for (const file of files) {
        expect(await store.bytes(store.get(file.id))).toEqual(Buffer.from(file.name))
        bridge.mockResolvedValueOnce({ ok: true, data: { ...file, id: 'remote-' + file.name } })
      }
      await manager.onRemoteEvent({ kind: 'host_online', hostId: 'devbox', hostName: 'DevBox' })
      await vi.waitFor(async () => {
        const started = (await manager.workOf(params.botId)).find((r) => r.id === waiting.id)
        expect(started?.status).toBe('running')
        expect(started?.attachmentIds).toEqual(params.attachmentIds)
      })
      expect(bridge).toHaveBeenCalledTimes(3)
      expect(remoteCalls.filter((call) => call.kind === 'dispatch_session')).toMatchObject([
        {
          prompt: [
            { type: 'text', text: params.prompt },
            { ref: { attachment: { id: 'remote-a.txt' } } },
            { ref: { attachment: { id: 'remote-b.txt' } } },
          ],
        },
      ])
      for (const file of files) expect(store.view(file.id)).toEqual(file)
    },
  )

  const devbox = { targetHostId: 'devbox', projectPath: '/srv/api' }

  it('holds work without cleaning the peer when an attachment stream closes', async () => {
    online = true
    const { manager, params, files, bridge, store } = await setupAttachments()
    bridge.mockResolvedValueOnce({ ok: true, data: files[0] }).mockImplementationOnce((call) =>
      handleHostBridgeCall({
        call,
        hosts: [],
        openHostIds: new Set(['devbox']),
        callHost: async () => {
          throw new PortRequestError({ code: 'unavailable', message: 'Stream 11 closed' })
        },
      }),
    )
    const work = await manager.dispatch({ ...params, ...devbox })
    expect(work.status).toBe('waiting_host')
    expect(bridge).toHaveBeenCalledTimes(2)
    for (const file of files) expect(store.view(file.id)).toEqual(file)
  })

  it('never reuses local attachment ids on another Home Host', async () => {
    const { manager, params } = await setupAttachments()
    const waiting = await manager.dispatch({ ...devbox, ...params })
    const moved = parseMovedRequest(waiting)!
    expect(moved.attachmentIds).toBeUndefined()
    expect(moved.attachmentsUnavailable).toBe(true)
    expect(storedAttachments({ attachmentIds: [] })).toEqual({})
    for (const attachmentIds of ['bad', [3], ['one', ' '], Array(ATTACHMENT_LIMIT + 1).fill('x')]) {
      expect(storedAttachments({ attachmentIds })).toEqual({ attachmentsUnavailable: true })
    }
    expect(storedAttachments({ attachmentIds: ['one'] })).toEqual({ attachmentIds: ['one'] })
  })

  it('keeps empty ids text-only and reports a missing store for actual files', async () => {
    online = true
    const manager = makeManager()
    await manager.load()
    const bot = await makeBot(manager)
    const params = { ...devbox, botId: bot.id, title: 'Test', prompt: 'Hello' }
    const failed = await manager.dispatch({ ...params, attachmentIds: ['file'] })
    expect(failed.status).toBe('failed')
    expect(failed.error).toMatch(/Attachments are unavailable/)
    await manager.dispatch({ ...params, attachmentIds: [] })
    expect(remoteCalls.filter((call) => call.kind === 'dispatch_session')).toMatchObject([
      { prompt: 'Hello' },
    ])
  })

  it.each(['archiveRequests', 'archiveDone', 'deleteRequests', 'retryOf'] as const)(
    'protects a terminal request from %s while retry uploads its files',
    async (action) => {
      const { manager, params, files, bridge, store } = await setupAttachments()
      const waiting = await manager.dispatch({ ...devbox, ...params })
      const { id } = await manager.cancelRequest(waiting.id)
      online = true
      let finish!: () => void
      const upload = new Promise<HostBridgeAnswer>((resolve) => {
        finish = () => resolve({ ok: true, data: files[0] })
      })
      bridge.mockReturnValueOnce(upload).mockResolvedValueOnce({ ok: true, data: files[1] })
      const retry = manager.retryPending(id)
      let work: BotRequest
      try {
        await vi.waitFor(() => expect(bridge).toHaveBeenCalledOnce())
        if (action === 'archiveRequests') {
          expect(await manager.archiveRequests([id])).toEqual({ requests: [] })
        } else if (action === 'archiveDone') {
          expect(await manager.archiveDone(params.botId)).toEqual({ archived: 0 })
        } else if (action === 'deleteRequests') {
          await expect(manager.deleteRequests([id])).rejects.toMatchObject({ code: 'restricted' })
        } else {
          await expect(
            manager.dispatch({
              ...devbox,
              botId: params.botId,
              retryOf: id,
              title: 'Redo',
              prompt: 'Go',
            }),
          ).rejects.toMatchObject({ code: 'conflict' })
        }
        for (const file of files) expect(store.view(file.id)).toEqual(file)
      } finally {
        finish()
        work = await retry
      }
      expect(work).toMatchObject({ status: 'running', archivedAt: null })
      expect(remoteCalls.filter((call) => call.kind === 'dispatch_session')).toHaveLength(1)
    },
  )

  it('keeps the retry slot and writer guard when a cancelled upload finishes late', async () => {
    online = true
    const { manager, params, files, bridge } = await setupAttachments(2)
    const pauseUpload = () => {
      let finish!: (answer: HostBridgeAnswer) => void
      const upload = new Promise<HostBridgeAnswer>((resolve) => {
        finish = resolve
      })
      bridge.mockResolvedValueOnce({ ok: true, data: files[0] }).mockReturnValueOnce(upload)
      return () => finish({ ok: true, data: files[1] })
    }
    const finishFirst = pauseUpload()
    const first = manager.dispatch({ ...devbox, ...params, currentBranch: true })
    await vi.waitFor(() => expect(bridge).toHaveBeenCalledTimes(2))
    const [request] = await manager.workOf(params.botId)
    await manager.cancelRequest(request!.id)
    const finishRetry = pauseUpload()
    const retry = manager.retryPending(request!.id)
    await vi.waitFor(() => expect(bridge).toHaveBeenCalledTimes(4))
    finishFirst()
    await first

    const local = {
      botId: params.botId,
      targetHostId: null,
      projectPath: '',
      workspace: true as const,
    }
    const spare = await manager.dispatch({ ...local, title: 'Spare', prompt: 'Spare' })
    const overflow = await manager.dispatch({ ...local, title: 'Overflow', prompt: 'Overflow' })
    const writer = await manager.dispatch({
      ...devbox,
      botId: params.botId,
      currentBranch: true,
      title: 'Writer',
      prompt: 'Writer',
    })
    finishRetry()
    expect((await retry).status).toBe('running')
    expect(spare.status).toBe('running')
    expect(overflow.status).toBe('queued')
    expect(writer).toMatchObject({ status: 'queued', waitsForWriter: true, waitsFor: request!.id })
  })

  it('does not publish a stale launch after local copy cleanup overlaps a retry', async () => {
    const { manager, params, store } = await setupAttachments(2)
    let resume!: () => void
    const pending = new Promise<void>((resolve) => {
      resume = resolve
    })
    const release = store.release.bind(store)
    const cleanup = vi.spyOn(store, 'release').mockImplementationOnce(async (ids) => {
      await pending
      await release(ids)
    })
    vi.mocked(sessions.bridge.createWorkSession).mockRejectedValueOnce(new Error('Launch failed'))
    const launching = manager.dispatch({
      ...params,
      workspace: true,
      projectPath: '',
      targetHostId: null,
    })
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce())
    const [failed] = await manager.workOf(params.botId)
    const retry = await manager.retryPending(failed!.id)
    expect(retry.status).toBe('running')
    const before = workEvents.filter((id) => id === retry.id).length
    expect(before).toBeGreaterThan(0)
    resume()
    await launching
    expect(workEvents.filter((id) => id === retry.id)).toHaveLength(before)
    expect(sessions.bridge.createWorkSession).toHaveBeenCalledTimes(2)
  })

  it('releases SQLite-only and in-memory request files once when deleting a Bot', async () => {
    const { manager, params, store, files, toolFiles } = await setupAttachments()
    const waiting = await manager.dispatch({ ...params, ...devbox })
    const cancelled = await manager.cancelRequest(waiting.id)
    await manager.dispose()
    clock += 4 * 86_400_000
    const disk = new BotStorage(tmpDir, () => {}, { now: () => clock })
    try {
      const recent = Array.from({ length: 101 }, (_, n) => ({
        ...cancelled,
        id: 'req-recent-' + n,
        createdAt: clock - n,
        updatedAt: clock - n,
        attachmentIds: n === 0 ? [files[0]!.id] : undefined,
      }))
      await disk.saveRequests([cancelled, ...recent])
      const window = await disk.records.requestWindow()
      expect(window?.requests.map((r) => r.id)).not.toContain(cancelled.id)
      expect((await disk.records.allRequests(params.botId))?.map((r) => r.id)).toContain(
        cancelled.id,
      )
    } finally {
      await disk.close()
    }
    const again = makeManager({ toolFiles })
    await again.load()
    const release = vi.spyOn(store, 'release')
    await again.delete(params.botId)
    for (const file of files) expect(() => store.get(file.id)).toThrow()
    expect(release.mock.calls.flatMap(([ids]) => ids).sort()).toEqual(
      [...params.attachmentIds].sort(),
    )
  })

  it('wakes a same-folder writer when the preceding upload was cancelled', async () => {
    online = true
    const { manager, params, files, bridge } = await setupAttachments()
    let finish!: (answer: HostBridgeAnswer) => void
    const upload = new Promise<HostBridgeAnswer>((resolve) => {
      finish = resolve
    })
    bridge.mockResolvedValueOnce({ ok: true, data: files[0] }).mockReturnValueOnce(upload)
    const target = { ...devbox, currentBranch: true as const, botId: params.botId }
    const launching = manager.dispatch({ ...target, ...params })
    await vi.waitFor(() => expect(bridge).toHaveBeenCalledTimes(2))
    const [first] = await manager.workOf(params.botId)
    const next = await manager.dispatch({ ...target, title: 'Next', prompt: 'Second' })
    expect(next).toMatchObject({
      status: 'queued',
      waitsFor: first!.id,
      waitsForWriter: true,
      inPlace: true,
    })
    await manager.cancelRequest(first!.id)
    await new Promise<void>((resolve) => setImmediate(resolve))
    finish({ ok: true, data: files[1] })
    expect((await launching).status).toBe('cancelled')
    await vi.waitFor(() => {
      expect(remoteCalls.filter((call) => call.kind === 'dispatch_session')).toMatchObject([
        { title: 'Next' },
      ])
    })
  })

  it('wakes the next queued request when a cancelled upload releases the only slot', async () => {
    online = true
    const { manager, params, files, bridge } = await setupAttachments()
    let finish!: (answer: HostBridgeAnswer) => void
    const upload = new Promise<HostBridgeAnswer>((resolve) => {
      finish = resolve
    })
    bridge.mockResolvedValueOnce({ ok: true, data: files[0] }).mockReturnValueOnce(upload)
    const launching = manager.dispatch({ ...params, ...devbox })
    await vi.waitFor(() => expect(bridge).toHaveBeenCalledTimes(2))
    const [first] = await manager.workOf(params.botId)
    const next = await dispatchRemote(manager, params.botId, 'Next')
    expect(next.status).toBe('queued')
    await manager.cancelRequest(first!.id)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(remoteCalls.some((call) => call.kind === 'dispatch_session')).toBe(false)
    finish({ ok: true, data: files[1] })
    expect((await launching).status).toBe('cancelled')
    await vi.waitFor(() => {
      expect(remoteCalls.filter((call) => call.kind === 'dispatch_session')).toMatchObject([
        { title: 'Next' },
      ])
    })
  })

  it.each([true, false])('honors cancellation during upload (upload succeeds: %s)', async (ok) => {
    online = true
    const { manager, params, files, bridge, store } = await setupAttachments()
    let finish!: (answer: HostBridgeAnswer) => void
    const upload = new Promise<HostBridgeAnswer>((resolve) => {
      finish = resolve
    })
    bridge.mockResolvedValueOnce({ ok: true, data: files[0] }).mockReturnValueOnce(upload)
    const launching = manager.dispatch({ ...params, ...devbox })
    await vi.waitFor(() => expect(bridge).toHaveBeenCalledTimes(2))
    const [work] = await manager.workOf(params.botId)
    await manager.cancelRequest(work!.id)
    finish(ok ? { ok: true, data: files[1] } : { ok: false, code: 'offline', message: 'Offline' })
    expect(await launching).toMatchObject({ status: 'cancelled', sessionId: null })
    expect(remoteCalls.some((call) => call.kind === 'dispatch_session')).toBe(false)
    for (const file of files) expect(store.view(file.id)).toEqual(file)
    await manager.deleteRequests([work!.id])
    for (const file of files) expect(() => store.get(file.id)).toThrow()
  })

  it.each(['offline', 'timeout'] as const)(
    'avoids a cleanup RPC to an unreachable peer after %s',
    async (code) => {
      online = true
      const { manager, params, files, bridge } = await setupAttachments()
      for (const unsent of [false, true]) {
        for (const file of files) bridge.mockResolvedValueOnce({ ok: true, data: file })
        dispatchFailure = {
          ok: false,
          code,
          message: 'No reply',
          ...(unsent ? { unsent: true } : {}),
        }
        const result = await manager.dispatch({ ...params, ...devbox })
        expect(result.status).toBe('waiting_host')
        const removals = bridge.mock.calls.filter(([call]) => call.kind === 'remove_attachments')
        expect(removals).toHaveLength(0)
      }
    },
  )

  it.each(['offline', 'failed'] as const)(
    'wakes queued work when a read-only upload fails (%s) and releases the only slot',
    async (code) => {
      online = true
      const { manager, params, bridge, files } = await setupAttachments()
      let finish!: (answer: HostBridgeAnswer) => void
      const upload = new Promise<HostBridgeAnswer>((resolve) => {
        finish = resolve
      })
      bridge.mockResolvedValueOnce({ ok: true, data: files[0] }).mockReturnValueOnce(upload)
      const first = manager.dispatch({ ...params, ...devbox, level: 'read' })
      await vi.waitFor(() => expect(bridge).toHaveBeenCalledTimes(2))
      const next = await dispatchRemote(manager, params.botId, 'Next')
      expect(next.status).toBe('queued')
      finish({ ok: false, code, message: 'Upload failed' })
      expect(await first).toMatchObject({
        level: 'read',
        status: code === 'offline' ? 'waiting_host' : 'failed',
      })
      const removals = bridge.mock.calls.filter(([call]) => call.kind === 'remove_attachments')
      expect(removals).toHaveLength(code === 'offline' ? 0 : 1)
      await vi.waitFor(() => {
        expect(remoteCalls.filter((call) => call.kind === 'dispatch_session')).toMatchObject([
          { title: 'Next' },
        ])
      })
    },
  )

  it('does not turn cancellation during a remote dispatch into waiting_host', async () => {
    online = true
    const { manager, params, bridge, files } = await setupAttachments()
    for (const file of files) bridge.mockResolvedValueOnce({ ok: true, data: file })
    let finish!: (answer: BotRemoteAnswer) => void
    dispatchFailure = new Promise((resolve) => {
      finish = resolve
    })
    const launching = manager.dispatch({ ...params, ...devbox })
    await vi.waitFor(() =>
      expect(remoteCalls.some((call) => call.kind === 'dispatch_session')).toBe(true),
    )
    const [work] = await manager.workOf(params.botId)
    await manager.cancelRequest(work!.id)
    finish({ ok: false, code: 'offline', message: 'Lost connection' })
    expect((await launching).status).toBe('cancelled')
    expect(bridge).toHaveBeenCalledTimes(2)
  })

  it.each(['observed', 'probe'] as const)(
    'adopts the %s session when a terminal retry loses its dispatch reply',
    async (source) => {
      const { manager, params, files, bridge } = await setupAttachments()
      const waiting = await manager.dispatch({ ...params, ...devbox })
      const cancelled = await manager.cancelRequest(waiting.id)
      expect(cancelled.status).toBe('cancelled')
      online = true
      for (const file of files) bridge.mockResolvedValueOnce({ ok: true, data: file })
      let finish!: (answer: BotRemoteAnswer) => void
      dispatchFailure = new Promise((resolve) => {
        finish = resolve
      })
      const retry = manager.retryPending(cancelled.id)
      await vi.waitFor(() =>
        expect(remoteCalls.some((call) => call.kind === 'dispatch_session')).toBe(true),
      )
      if (source === 'observed') {
        await manager.onRemoteEvent({
          kind: 'session_update',
          hostId: devbox.targetHostId,
          botRequestId: cancelled.id,
          botId: params.botId,
          sessionId: 'accepted',
          status: 'running',
          permissionCount: 0,
        })
        finish({ ok: false, code: 'offline', message: 'Disconnected' })
      } else {
        probeReply = Promise.resolve({ ok: true, data: { sessionId: 'accepted' } })
        finish({ ok: false, code: 'timeout', message: 'No reply' })
      }
      expect(await retry).toMatchObject({ status: 'running', sessionId: 'accepted', error: null })
      expect(remoteCalls.filter((call) => call.kind === 'find_request_session')).toHaveLength(
        source === 'probe' ? 1 : 0,
      )
      await manager.onRemoteEvent({ kind: 'host_online', hostId: 'devbox', hostName: 'DevBox' })
      expect(remoteCalls.filter((call) => call.kind === 'dispatch_session')).toHaveLength(1)
      expect(bridge).toHaveBeenCalledTimes(files.length)
    },
  )

  it.each(['observed', 'probe'] as const)(
    'discards the stale %s session without adopting it on a failed remote launch',
    async (source) => {
      online = true
      const { manager, params, files, bridge } = await setupAttachments(2)
      for (const file of files) bridge.mockResolvedValueOnce({ ok: true, data: file })
      let finish!: (answer: BotRemoteAnswer) => void
      const pending = new Promise<BotRemoteAnswer>((resolve) => {
        finish = resolve
      })
      const timeout = { ok: false, code: 'timeout', message: 'No reply' } as const
      dispatchFailure = source === 'observed' ? pending : timeout
      if (source === 'probe') probeReply = pending
      const first = manager.dispatch({ ...params, ...devbox })
      const waitingFor = source === 'observed' ? 'dispatch_session' : 'find_request_session'
      await vi.waitFor(() =>
        expect(remoteCalls.some((call) => call.kind === waitingFor)).toBe(true),
      )
      const [work] = await manager.workOf(params.botId)
      if (source === 'observed') {
        await manager.onRemoteEvent({
          kind: 'session_update',
          hostId: devbox.targetHostId,
          botRequestId: work!.id,
          botId: params.botId,
          sessionId: 'late',
          status: 'running',
          permissionCount: 0,
        })
      }
      await manager.cancelRequest(work!.id)
      dispatchFailure = undefined
      if (source === 'probe') {
        for (const file of files) bridge.mockResolvedValueOnce({ ok: true, data: file })
        expect((await manager.retryPending(work!.id)).sessionId).toBe('remote-1')
      }
      finish(source === 'observed' ? timeout : { ok: true, data: { sessionId: 'late' } })
      const result = await first
      expect(result.status).toBe(source === 'observed' ? 'cancelled' : 'running')
      expect(result.sessionId).toBe(source === 'observed' ? null : 'remote-1')
      expect(
        remoteCalls.filter((c) => c.kind === 'stop_session' || c.kind === 'delete_session'),
      ).toEqual([
        { kind: 'stop_session', hostId: 'devbox', sessionId: 'late' },
        { kind: 'delete_session', hostId: 'devbox', sessionId: 'late' },
      ])
    },
  )

  it('blocks moving retryable attachment work before exporting to an older host', async () => {
    online = true
    const { manager, params, bridge, files } = await setupAttachments()
    for (const file of files) bridge.mockResolvedValueOnce({ ok: true, data: file })
    dispatchFailure = { ok: false, code: 'failed', message: 'Rejected' }
    const failed = await manager.dispatch({ ...params, ...devbox })
    expect(failed.status).toBe('failed')
    await expect(manager.moveHome(params.botId, 'devbox')).rejects.toThrow(/needs attachments/)
    expect(remoteCalls.some((call) => call.kind === 'move_bot')).toBe(false)
  })

  it.each(['archive', 'cleanup', 'expired', 'missing'])(
    'moves attachment history without dangling ids after %s',
    async (mode) => {
      online = true
      const { manager, params, bridge, files, store } = await setupAttachments()
      for (const file of files) bridge.mockResolvedValueOnce({ ok: true, data: file })
      dispatchFailure = { ok: false, code: 'failed', message: 'Rejected' }
      const failed = await manager.dispatch({ ...params, ...devbox })
      if (mode === 'archive') await manager.archiveRequests([failed.id])
      if (mode === 'cleanup') {
        await manager.cleanupRequests([failed.id])
        for (const file of files) expect(() => store.get(file.id)).toThrow()
        expect(failed.attachmentsUnavailable).toBe(true)
      }
      if (mode === 'expired') clock += 31 * 86_400_000
      if (mode === 'missing') await store.release([files[0]!.id])
      await manager.moveHome(params.botId, 'devbox')
      const moved = remoteCalls.find((call) => call.kind === 'move_bot')
      expect(moved?.bundle.requests[0]).toMatchObject({
        id: failed.id,
        attachmentsUnavailable: true,
      })
      expect(moved?.bundle.requests[0]).not.toHaveProperty('attachmentIds')
      for (const file of files) expect(() => store.get(file.id)).toThrow()
    },
  )

  it.each([false, true])(
    'discards a late success without replacing a retry (remote %s)',
    async (remote) => {
      online = true
      const { manager, params, files, bridge, store } = await setupAttachments(2)
      let finish!: () => void
      const pending = new Promise<void>((resolve) => {
        finish = resolve
      })
      const created = { sessionId: 'late', branch: null }
      if (remote) {
        for (const attempt of [1, 2]) {
          for (const file of files)
            bridge.mockResolvedValueOnce({
              ok: true,
              data: { ...file, id: attempt + '-' + file.id },
            })
        }
        dispatchFailure = pending.then(() => ({ ok: true as const, data: created }))
      } else {
        vi.mocked(sessions.bridge.createWorkSession).mockReturnValueOnce(
          pending.then(() => created),
        )
      }
      const first = manager.dispatch(
        remote
          ? { ...params, ...devbox }
          : {
              ...params,
              workspace: true,
              targetHostId: null,
              projectPath: '',
            },
      )
      await vi.waitFor(() => {
        if (remote) expect(remoteCalls.some((call) => call.kind === 'dispatch_session')).toBe(true)
        else expect(sessions.bridge.createWorkSession).toHaveBeenCalledOnce()
      })
      const [work] = await manager.workOf(params.botId)
      await manager.cancelRequest(work!.id)
      dispatchFailure = undefined
      const replacement = (await manager.retryPending(work!.id)).sessionId
      expect(replacement).toBeTruthy()
      finish()
      expect(await first).toMatchObject({ status: 'running', sessionId: replacement })
      if (remote) {
        expect(remoteCalls).toContainEqual({
          kind: 'delete_session',
          hostId: 'devbox',
          sessionId: 'late',
        })
        expect(bridge).toHaveBeenCalledWith({
          kind: 'remove_attachments',
          hostId: 'devbox',
          ids: files.map((file) => '1-' + file.id),
        })
      } else {
        expect(sessions.deleted).toEqual(['late'])
        const prompt = vi.mocked(sessions.bridge.createWorkSession).mock.calls[0]![0].prompt
        if (typeof prompt === 'string') throw new Error('No attachments')
        for (const part of prompt) {
          if (part.type !== 'ref' || part.ref.kind !== 'attachment') continue
          const id = part.ref.attachment.id
          expect(() => store.get(id)).toThrow()
        }
      }
      for (const file of files) expect(store.view(file.id)).toEqual(file)
    },
  )

  it('keeps attachment validation failures intact through dispatchAsking', async () => {
    const { manager, params } = await setupAttachments()
    const error = new SessionToolError('invalid', 'Missing attachment')
    const attachments = {
      ids: async () => {
        throw error
      },
      adopt: vi.fn(),
    }
    await expect(
      manager.dispatchAsking(
        {
          ...params,
          workspace: true,
          targetHostId: null,
          projectPath: '',
          attachments,
        },
        'main',
        vi.fn(),
      ),
    ).rejects.toBe(error)
    expect(attachments.adopt).not.toHaveBeenCalled()
  })

  it('releases the request originals after work is delivered', async () => {
    const { manager, params, store, files } = await setupAttachments()
    const work = await manager.dispatch({
      ...params,
      workspace: true,
      targetHostId: null,
      projectPath: '',
    })
    await manager.onLocalSessionUpdate({
      sessionId: work.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(async () => {
      const [done] = await manager.workOf(params.botId)
      expect(done?.status).toBe('delivered')
      expect(done?.attachmentIds).toBeUndefined()
      expect(done?.attachmentsUnavailable).toBe(true)
      for (const file of files) expect(() => store.get(file.id)).toThrow()
    })
  })

  it('reuploads all attachments on retry after remote dispatch fails', async () => {
    online = true
    const { manager, params, bridge, files, store } = await setupAttachments()
    for (const attempt of [1, 2]) {
      for (const file of files) {
        bridge.mockResolvedValueOnce({ ok: true, data: { ...file, id: attempt + '-' + file.name } })
      }
      if (attempt === 1) bridge.mockResolvedValueOnce({ ok: true, data: null })
    }
    dispatchFailure = { ok: false, code: 'failed', message: 'Launch failed' }
    const failed = await manager.dispatch({ ...params, ...devbox })
    expect(failed.status).toBe('failed')
    expect(failed.attachmentIds).toEqual(params.attachmentIds)
    expect(bridge).toHaveBeenCalledWith({
      kind: 'remove_attachments',
      hostId: 'devbox',
      ids: ['1-a.txt', '1-b.txt'],
    })
    for (const file of files)
      expect(await store.bytes(store.get(file.id))).toEqual(Buffer.from(file.name))
    dispatchFailure = undefined
    expect((await manager.retryPending(failed.id)).status).toBe('running')
    const calls = remoteCalls.filter((call) => call.kind === 'dispatch_session')
    expect(calls).toHaveLength(2)
    expect(calls[1]).toMatchObject({
      prompt: [
        { type: 'text', text: params.prompt },
        { ref: { attachment: { id: '2-a.txt' } } },
        { ref: { attachment: { id: '2-b.txt' } } },
      ],
    })
    for (const file of files) expect(store.view(file.id)).toEqual(file)
  })

  it('reuploads original files when a running remote request is cancelled and restarted', async () => {
    online = true
    const { manager, params, files, bridge, store } = await setupAttachments()
    for (const attempt of [1, 2]) {
      for (const file of files) {
        bridge.mockResolvedValueOnce({ ok: true, data: { ...file, id: attempt + '-' + file.name } })
      }
    }
    const first = await manager.dispatch({ ...params, ...devbox })
    expect(first.status).toBe('running')
    await manager.cancelRequest(first.id)
    expect((await manager.retryPending(first.id)).status).toBe('running')
    expect(bridge).toHaveBeenCalledTimes(4)
    const calls = remoteCalls.filter((call) => call.kind === 'dispatch_session')
    expect(calls[1]).toMatchObject({
      prompt: [
        { type: 'text', text: params.prompt },
        { ref: { attachment: { id: '2-a.txt' } } },
        { ref: { attachment: { id: '2-b.txt' } } },
      ],
    })
    await manager.cancelRequest(first.id)
    await manager.deleteRequests([first.id])
    for (const file of files) expect(() => store.get(file.id)).toThrow()
  })

  it('releases cancelled queued attachments only when permanently deleted', async () => {
    online = true
    const { manager, params, files, store } = await setupAttachments()
    await dispatchRemote(manager, params.botId)
    const queued = await manager.dispatch({ ...params, ...devbox })
    expect(queued.status).toBe('queued')
    await manager.cancelRequest(queued.id)
    for (const file of files) expect(store.view(file.id)).toEqual(file)
    await manager.deleteRequests([queued.id])
    for (const file of files) expect(() => store.get(file.id)).toThrow()
  })

  it('releases staged attachments when a replacement supersedes the request', async () => {
    const { manager, params, files, store } = await setupAttachments()
    const waiting = await manager.dispatch({ ...params, ...devbox })
    expect(waiting.status).toBe('waiting_host')
    await manager.dispatch({
      ...devbox,
      botId: params.botId,
      retryOf: waiting.id,
      title: 'Replacement',
      prompt: 'New work',
    })
    for (const file of files) expect(() => store.get(file.id)).toThrow()
  })

  it('waits outside the concurrency count and starts once the computer is back', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await makeBot(manager)
    const waiting = await dispatchRemote(manager, bot.id)
    expect(waiting.status).toBe('waiting_host')

    // The one slot is still free for other work.
    const local = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Local',
      prompt: 'Local',
    })
    expect(local.status).toBe('running')
    await manager.onLocalSessionUpdate({
      sessionId: local.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })

    online = true
    await manager.onRemoteEvent({ kind: 'host_online', hostId: 'devbox', hostName: 'DevBox' })
    await vi.waitFor(async () => {
      const started = (await manager.workOf(bot.id)).find((r) => r.id === waiting.id)!
      expect(started.status).toBe('running')
      expect(started.sessionId).toBe('remote-1')
      expect(started.waitingSince).toBeUndefined()
    })
    expect(notices).toHaveLength(1)
    expect(notices[0]!.body).toContain('Run tests')
  })

  it('expires work that waited a day for its computer, notifying once', async () => {
    const manager = makeManager({ waitHostMs: 30 })
    await manager.load()
    const bot = await makeBot(manager)
    const waiting = await dispatchRemote(manager, bot.id)
    expect(waiting.status).toBe('waiting_host')
    clock += 60
    await vi.waitFor(async () =>
      expect((await manager.workOf(bot.id)).find((r) => r.id === waiting.id)?.status).toBe(
        'expired',
      ),
    )
    expect(notices).toHaveLength(1)
    expect(notices[0]!.body).toContain('24 hours')

    // Coming back later starts nothing.
    online = true
    await manager.onRemoteEvent({ kind: 'host_online', hostId: 'devbox', hostName: 'DevBox' })
    expect(remoteCalls.some((c) => c.kind === 'dispatch_session')).toBe(false)
  })

  it('resumes work its computer cut off three times, then waits for the user', async () => {
    online = true
    const manager = makeManager()
    await manager.load()
    const bot = await makeBot(manager)
    const req = await dispatchRemote(manager, bot.id)
    expect(req.status).toBe('running')

    // Unreachable is not a failure.
    online = false
    clock += 1_000
    await manager.onRemoteEvent({ kind: 'host_offline', hostId: 'devbox' })
    let now = (await manager.workOf(bot.id))[0]!
    expect(now.status).toBe('running')
    expect(now.cutAt).toBe(clock)

    // Back, and its turn never ended: it was cut off and resumes once.
    online = true
    clock += 1_000
    remoteState = {
      status: 'closed',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      workPending: false,
    }
    await manager.onRemoteEvent({ kind: 'host_online', hostId: 'devbox', hostName: 'DevBox' })
    now = (await manager.workOf(bot.id))[0]!
    expect(now.status).toBe('running')
    expect(now.interruptions).toBe(1)
    expect(now.cutAt).toBeUndefined()
    const resumes = remoteCalls.filter((c) => c.kind === 'send_session')
    expect(resumes).toHaveLength(1)

    // Cut off again and again: Needs you, and an idle update does not finish it.
    for (const status of ['running', 'running', 'waiting_user']) {
      online = false
      clock += 1_000
      await manager.onRemoteEvent({ kind: 'host_offline', hostId: 'devbox' })
      online = true
      clock += 1_000
      await manager.onRemoteEvent({ kind: 'host_online', hostId: 'devbox', hostName: 'DevBox' })
      now = (await manager.workOf(bot.id))[0]!
      expect(now.status).toBe(status)
    }
    expect(now.interruptions).toBe(4)
    expect(remoteCalls.filter((c) => c.kind === 'send_session')).toHaveLength(3)
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'devbox',
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: null,
    })
    expect((await manager.workOf(bot.id))[0]!.status).toBe('waiting_user')
  })

  it('keeps work that went on while its computer was unreachable', async () => {
    online = true
    const manager = makeManager()
    await manager.load()
    const bot = await makeBot(manager)
    const req = await dispatchRemote(manager, bot.id)
    online = false
    await manager.onRemoteEvent({ kind: 'host_offline', hostId: 'devbox' })
    online = true
    remoteState = {
      status: 'running',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      workPending: false,
    }
    await manager.onRemoteEvent({ kind: 'host_online', hostId: 'devbox', hostName: 'DevBox' })
    const now = (await manager.workOf(bot.id))[0]!
    expect(now.status).toBe('running')
    expect(now.cutAt).toBeUndefined()
    expect(now.interruptions).toBeUndefined()
    expect(remoteCalls.some((c) => c.kind === 'send_session')).toBe(false)

    // It finished on its own afterwards: delivered as usual.
    clock += 1_000
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'devbox',
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
    })
    expect((await manager.workOf(bot.id))[0]!.status).toBe('delivered')
  })

  it('moves a Bot home with its role, memory, folder, grants and work record', async () => {
    online = true
    const otherDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3695-b-'))
    const memoryRoot = path.join(tmpDir, 'memory')
    const otherMemory = path.join(otherDir, 'memory')
    let target: BotManager | null = null
    const source = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      memoryDir: (botId) => path.join(memoryRoot, botId),
      remote: async (call): Promise<BotRemoteAnswer> => {
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'devbox',
                name: 'DevBox',
                platform: 'linux',
                online: true,
                self: false,
                projects: [],
                agents: [],
                load: null,
              },
            ],
          }
        }
        if (call.kind === 'move_bot') {
          const moved = await target!.moveIn(call.bundle, 'macbook')
          return { ok: true, data: moved }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: () => {},
      now: () => clock,
    })
    target = new BotManager({
      userDataPath: otherDir,
      platform: 'linux',
      hostName: () => 'DevBox',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: makeFakeSessionBridge().bridge,
      memoryDir: (botId) => path.join(otherMemory, botId),
      remote: async () => ({ ok: true, data: [] }),
      emit: () => {},
      log: () => {},
      now: () => clock,
    })
    managers.push(source, target)
    try {
      await source.load()
      await target.load()
      const bot = await source.create({
        name: 'Dev',
        handle: 'dev',
        agentId: 'claude-code',
        roleMarkdown: 'Reviews pull requests.',
        grants: [
          { kind: 'computer', hostId: null, level: 'commands' },
          { kind: 'project', hostId: 'devbox', path: '/srv/api', level: 'write' },
        ],
      })
      await mkdir(path.join(memoryRoot, bot.id), { recursive: true })
      await writeFile(path.join(memoryRoot, bot.id, 'mem-1.md'), 'Run lint first.')
      const workspace = path.join(tmpDir, 'bots', bot.id, 'workspace')
      await mkdir(path.join(workspace, 'notes'), { recursive: true })
      await writeFile(path.join(workspace, 'notes', 'todo.md'), 'Ship it')
      const req = await source.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: tmpDir,
        title: 'Read',
        prompt: 'Read',
        workspace: true,
      })

      // Not while its work runs.
      await expect(source.moveHome(bot.id, 'devbox')).rejects.toThrow(/still has work/)
      await source.onLocalSessionUpdate({
        sessionId: req.sessionId!,
        status: 'ready',
        permissionCount: 0,
      })

      await source.moveHome(bot.id, 'devbox')
      expect((await source.list()).bots.some((b) => b.id === bot.id)).toBe(false)
      await expect(stat(path.join(memoryRoot, bot.id))).rejects.toThrow()

      const moved = await target.get(bot.id)
      expect(moved.roleMarkdown).toBe('Reviews pull requests.')
      expect(moved.mainSessionId).toBeNull()
      expect(moved.grants).toEqual([
        { kind: 'computer', hostId: 'macbook', level: 'full' },
        { kind: 'project', hostId: null, path: '/srv/api', level: 'full' },
      ])
      expect(await readFile(path.join(otherMemory, bot.id, 'mem-1.md'), 'utf8')).toBe(
        'Run lint first.',
      )
      const movedWorkspace = path.join(otherDir, 'bots', bot.id, 'workspace')
      expect(await readFile(path.join(movedWorkspace, 'notes', 'todo.md'), 'utf8')).toBe('Ship it')
      const record = await target.workOf(bot.id)
      expect(record.map((r) => [r.id, r.targetHostId, r.status])).toEqual([
        [req.id, 'macbook', 'delivered'],
      ])
    } finally {
      await source.dispose()
      await target.dispose()
      await rm(otherDir, { recursive: true, force: true })
    }
  })

  it('disables bound Routines on the old host when moving a Bot home and prevents bot_unavailable skips (#7773)', async () => {
    const otherDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-move-routines-'))
    const memoryRoot = path.join(tmpDir, 'memory', 'bots')
    const otherMemory = path.join(otherDir, 'memory', 'bots')
    let clock = Date.UTC(2026, 10, 25, 12, 0, 0)
    let timer: (() => void) | null = null
    let allowMove = false
    let sessionSeq = 0
    const disabledCalls: string[] = []
    const prepareCalls: string[] = []
    const createdSessionIds: string[] = []
    const runEvents: RoutineRun[] = []

    const target = new BotManager({
      userDataPath: otherDir,
      platform: 'linux',
      hostName: () => 'DevBox',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: makeFakeSessionBridge().bridge,
      memoryDir: (botId) => path.join(otherMemory, botId),
      remote: async () => ({ ok: true, data: [] }),
      emit: () => {},
      log: () => {},
      now: () => clock,
    })

    const routines = new RoutinesManager({
      userDataPath: tmpDir,
      file: routinesFile(tmpDir, () => {}),
      threads: null,
      sessions: {
        createRun: async (params) => {
          const id = `routine-session-${++sessionSeq}`
          createdSessionIds.push(id)
          routines.hooks.sessionCreated(id, params.routine)
          return { id, branch: null } as SessionSummary
        },
        cancel: async () => {},
        delete: async () => {},
        has: () => false,
        runHold: () => null,
        settledRunHold: async () => null,
        summary: () => null,
      },
      agents: {
        limits: () => [],
        modelOption: () => undefined,
        readLimits: async () => {},
        name: () => 'Claude Code',
      },
      bots: {
        resolveAgent: (botId, routine) => source.resolveRoutineAgent(botId, routine),
        prepareRun: async (botId, routine) => {
          prepareCalls.push(botId)
          return source.prepareRoutineRun(botId, routine)
        },
        recordRun: (params) => source.recordRoutineRun(params),
        notifyRunEnded: (botId, routine, run) => source.notifyRoutineRunEnded(botId, routine, run),
      },
      log: () => {},
      events: {
        changed: () => {},
        removed: () => {},
        run: (run) => runEvents.push(run),
        working: () => {},
        attention: () => {},
        paused: () => {},
      },
      resolveProject: async (folder) => folder,
      timeZone: () => 'UTC',
      clock: {
        now: () => clock,
        setTimeout: (callback) => {
          timer = callback
          return 1
        },
        clearTimeout: () => {
          timer = null
        },
      },
    })

    const source = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: makeFakeSessionBridge().bridge,
      memoryDir: (botId) => path.join(memoryRoot, botId),
      disableRoutines: async (botId) => {
        disabledCalls.push(botId)
        await routines.disableForBot(botId)
      },
      remote: async (call): Promise<BotRemoteAnswer> => {
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'devbox',
                name: 'DevBox',
                platform: 'linux',
                online: true,
                self: false,
                projects: [],
                agents: [],
                load: null,
              },
            ],
          }
        }
        if (call.kind === 'move_bot') {
          if (!allowMove) return { ok: false, code: 'failed', message: 'target rejected move' }
          const moved = await target.moveIn(call.bundle, 'macbook')
          return { ok: true, data: moved }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: () => {},
      now: () => clock,
    })
    managers.push(source, target)

    const settleAsync = async () => {
      for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done))
    }
    const tickTo = async (at: number) => {
      clock = at
      const fire = timer
      timer = null
      fire?.()
      await settleAsync()
    }

    try {
      await source.load()
      await target.load()
      await routines.load()

      const movingBot = await source.create({
        name: 'Mover',
        handle: 'mover',
        agentId: 'claude-code',
      })
      const stayingBot = await source.create({
        name: 'Stayer',
        handle: 'stayer',
        agentId: 'claude-code',
      })

      const movingRoutine = await routines.create({
        name: 'Mover hourly',
        prompt: 'Check moving bot status',
        agentId: 'claude-code',
        projectPath: null,
        botId: movingBot.id,
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: clock } },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 60,
        keptRunSessions: 100,
      })
      const stayingRoutine = await routines.create({
        name: 'Stayer hourly',
        prompt: 'Check staying bot status',
        agentId: 'claude-code',
        projectPath: null,
        botId: stayingBot.id,
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: clock } },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 60,
        keptRunSessions: 100,
      })
      routines.start()

      // Failed moveHome must not disable Host A's bound routines.
      await expect(source.moveHome(movingBot.id, 'devbox')).rejects.toThrow(/target rejected move/)
      expect(disabledCalls).toEqual([])
      expect((await routines.list()).routines.find((r) => r.id === movingRoutine.id)?.enabled).toBe(
        true,
      )

      // Successful moveHome disables movingBot's routines on Host A while leaving stayingBot's active.
      allowMove = true
      await source.moveHome(movingBot.id, 'devbox')
      expect(disabledCalls).toEqual([movingBot.id])
      expect((await source.list()).bots.some((b) => b.id === movingBot.id)).toBe(false)
      expect((await target.get(movingBot.id)).handle).toBe('mover')

      const afterMove = (await routines.list()).routines
      const movedView = afterMove.find((r) => r.id === movingRoutine.id)
      const stayedView = afterMove.find((r) => r.id === stayingRoutine.id)
      expect(movedView?.enabled).toBe(false)
      expect(movedView?.state).toBe('off')
      expect(movedView?.nextRunAt).toBeNull()
      expect(stayedView?.enabled).toBe(true)
      expect(stayedView?.state).toBe('on')
      expect(stayedView?.nextRunAt).not.toBeNull()

      // Persisted routines.json on Host A has enabled: false for the moved Bot's routine.
      const reloaded = await routinesFile(tmpDir, () => {}).load()
      expect(reloaded.routines.find((r) => r.id === movingRoutine.id)?.enabled).toBe(false)
      expect(reloaded.routines.find((r) => r.id === stayingRoutine.id)?.enabled).toBe(true)

      // Advancing past multiple schedule ticks never fires movingRoutine or creates bot_unavailable skips.
      await tickTo(Date.UTC(2026, 10, 25, 13, 0, 0))
      await vi.waitFor(() => {
        expect(
          runEvents.filter(
            (run) => run.routineId === stayingRoutine.id && run.status === 'running',
          ),
        ).toHaveLength(1)
      })
      routines.hooks.turnEnded(createdSessionIds.at(-1)!, {
        stopReason: 'end_turn',
        error: null,
        output: 'ok',
        usage: null,
        changedFiles: [],
      })
      await vi.waitFor(() => {
        expect(
          runEvents.filter(
            (run) => run.routineId === stayingRoutine.id && run.status === 'succeeded',
          ),
        ).toHaveLength(1)
      })

      await tickTo(Date.UTC(2026, 10, 25, 14, 0, 0))
      await vi.waitFor(() => {
        expect(
          runEvents.filter(
            (run) => run.routineId === stayingRoutine.id && run.status === 'running',
          ),
        ).toHaveLength(2)
      })
      routines.hooks.turnEnded(createdSessionIds.at(-1)!, {
        stopReason: 'end_turn',
        error: null,
        output: 'ok',
        usage: null,
        changedFiles: [],
      })
      await vi.waitFor(() => {
        expect(
          runEvents.filter(
            (run) => run.routineId === stayingRoutine.id && run.status === 'succeeded',
          ),
        ).toHaveLength(2)
      })

      expect(prepareCalls.filter((id) => id === movingBot.id)).toEqual([])
      expect(
        runEvents.filter(
          (run) => run.routineId === movingRoutine.id || run.reason === 'bot_unavailable',
        ),
      ).toEqual([])
      expect(prepareCalls.filter((id) => id === stayingBot.id)).toHaveLength(2)

      // Delete path remains intact and disables stayingBot's routine cleanly as well.
      await source.delete(stayingBot.id)
      expect(disabledCalls).toEqual([movingBot.id, stayingBot.id])
      const afterDelete = (await routines.list()).routines.find((r) => r.id === stayingRoutine.id)
      expect(afterDelete?.enabled).toBe(false)
      expect(afterDelete?.nextRunAt).toBeNull()

      await tickTo(Date.UTC(2026, 10, 25, 15, 0, 0))
      expect(prepareCalls.filter((id) => id === stayingBot.id)).toHaveLength(2)
      expect(runEvents.filter((run) => run.reason === 'bot_unavailable')).toEqual([])
    } finally {
      await routines.shutdown()
      await source.dispose()
      await target.dispose()
      await rm(otherDir, { recursive: true, force: true })
    }
  })
})

describe('Bot topics and grouped retries (#3696)', () => {
  let tmpDir: string
  let sessions: ReturnType<typeof makeFakeSessionBridge>
  let manager: BotManager

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3696-'))
    sessions = makeFakeSessionBridge()
    manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> =>
        call.kind === 'list_targets' ? { ok: true, data: [] } : { ok: true, data: null },
      emit: () => {},
      log: () => {},
      reportDebounceMs: 5,
    })
    await manager.load()
  })

  afterEach(async () => {
    await manager.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  async function makeBot() {
    return manager.create({
      name: 'Review Bot',
      handle: 'rev',
      agentId: 'claude-code',
      roleMarkdown: 'Review pull requests.',
      grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 5 },
    })
  }

  function work(title: string, retryOf?: string) {
    return {
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title,
      prompt: title,
      ...(retryOf ? { retryOf } : {}),
    }
  }

  it('starts a new topic that keeps the role and the work record', async () => {
    const bot = await makeBot()
    const first = await manager.sendMain({ botId: bot.id, text: 'Review the open pull requests' })
    const req = await manager.dispatch({ botId: bot.id, ...work('Review #12') })

    const reset = await manager.resetMain(bot.id)
    expect(reset.mainSessionId).toBeNull()
    expect(sessions.archived).not.toContain(first.sessionId)
    expect(reset.chats?.find((chat) => chat.sessionId === first.sessionId)?.kind).toBe('user')
    expect(reset.roleMarkdown).toContain('Review pull requests.')
    expect((await manager.workOf(bot.id)).map((r) => r.id)).toEqual([req.id])

    const second = await manager.sendMain({ botId: bot.id, text: 'Anything new?' })
    expect(second.sessionId).not.toBe(first.sessionId)
    expect((await manager.get(bot.id)).mainSessionId).toBe(second.sessionId)
  })

  it('groups retries under one task and marks the earlier attempts superseded', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Review #12' })
    const r1 = await manager.dispatch({ botId: bot.id, ...work('Review #12') })
    const fail = (request: BotRequest) =>
      manager.onLocalSessionUpdate({
        sessionId: request.sessionId!,
        status: 'failed',
        permissionCount: 0,
        error: 'Network timeout',
      })
    await fail(r1)
    const r2 = await manager.dispatch({ botId: bot.id, ...work('Review #12 again', r1.id) })
    await fail(r2)
    const r3 = await manager.dispatch({ botId: bot.id, ...work('Review #12 once more', r2.id) })

    const all = await manager.workOf(bot.id)
    const byId = new Map(all.map((r) => [r.id, r]))
    expect(byId.get(r1.id)).toMatchObject({ supersededBy: r2.id })
    expect(byId.get(r1.id)?.attempt).toBeUndefined()
    expect(byId.get(r2.id)).toMatchObject({ taskId: r1.id, attempt: 2, supersededBy: r3.id })
    expect(byId.get(r3.id)).toMatchObject({ taskId: r1.id, attempt: 3 })
    expect(byId.get(r3.id)?.supersededBy).toBeUndefined()

    const { rows, earlier } = groupBotAttempts(all)
    expect(rows.map((r) => r.id)).toEqual([r3.id])
    expect(earlier.get(r3.id)?.map((r) => r.id)).toEqual([r2.id, r1.id])

    // The task survives a restart.
    await manager.dispose()
    manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      remote: async (): Promise<BotRemoteAnswer> => ({ ok: true, data: [] }),
      emit: () => {},
      log: () => {},
    })
    await manager.load()
    const reloaded = new Map((await manager.workOf(bot.id)).map((r) => [r.id, r]))
    expect(reloaded.get(r2.id)).toMatchObject({ taskId: r1.id, attempt: 2, supersededBy: r3.id })
  })

  it('cancels planned limit continuation when retry_of supersedes an earlier attempt and on restart (#5441)', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Ship release' })

    const r1 = await manager.dispatch({ botId: bot.id, ...work('Ship release') })
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'failed',
      permissionCount: 0,
      error: "You've hit your 5-hour limit",
    })
    expect(manager.isWorkSessionSuperseded(r1.sessionId!)).toBe(false)
    expect(sessions.cancelledContinues).toEqual([])

    const r2 = await manager.dispatch({ botId: bot.id, ...work('Ship release retry', r1.id) })
    expect(manager.isWorkSessionSuperseded(r1.sessionId!)).toBe(true)
    expect(manager.isWorkSessionSuperseded(r2.sessionId!)).toBe(false)
    expect(sessions.cancelledContinues).toEqual([r1.sessionId!])

    // On restart, load() proactively cancels any persisted continuation on superseded attempts.
    sessions.cancelledContinues.length = 0
    await manager.dispose()
    manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      remote: async (): Promise<BotRemoteAnswer> => ({ ok: true, data: [] }),
      emit: () => {},
      log: () => {},
      reportDebounceMs: 5,
    })
    await manager.load()
    expect(manager.isWorkSessionSuperseded(r1.sessionId!)).toBe(true)
    expect(manager.isWorkSessionSuperseded(r2.sessionId!)).toBe(false)
    expect(sessions.cancelledContinues).toEqual([r1.sessionId!])
  })

  it('identifies Bot-reported work sessions via reportsWorkSessionTo and excludes other chats or paused bots (#5479)', async () => {
    const bot = await makeBot()
    const { sessionId: mainSessionId } = await manager.sendMain({
      botId: bot.id,
      text: 'Build feature',
    })
    const req = await manager.dispatch({
      botId: bot.id,
      ...work('Build feature'),
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })

    expect(manager.reportsWorkSessionTo(null, req.sessionId!, mainSessionId)).toBe(true)
    expect(manager.reportsWorkSessionTo(null, req.sessionId!, 'other-chat-session')).toBe(false)

    // Paused bots do not deliver main reports, so reportsWorkSessionTo returns false.
    await manager.setPaused(bot.id, true)
    expect(manager.reportsWorkSessionTo(null, req.sessionId!, mainSessionId)).toBe(false)
    await manager.setPaused(bot.id, false)
    expect(manager.reportsWorkSessionTo(null, req.sessionId!, mainSessionId)).toBe(true)

    // Archived work requests are not reported until re-armed.
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: Date.now(),
    })
    await manager.archiveRequest(req.id)
    expect(manager.reportsWorkSessionTo(null, req.sessionId!, mainSessionId)).toBe(false)
    await manager.rearmForRework(null, req.sessionId!)
    expect(manager.reportsWorkSessionTo(null, req.sessionId!, mainSessionId)).toBe(true)
  })

  it("refuses a retry of work that is not this Bot's", async () => {
    const bot = await makeBot()
    await expect(
      manager.dispatch({ botId: bot.id, ...work('Review', 'req-unknown') }),
    ).rejects.toThrow(/retry_of/)
  })

  it('failed work attempts never inflate needsYouCount or override running status, across retries and restarts', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Run deploy checks' })

    // First attempt fails today: historical failures stay in Not done without setting needs_you.
    const r1 = await manager.dispatch({ botId: bot.id, ...work('Deploy check') })
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'failed',
      permissionCount: 0,
      error: 'Network timeout #1',
    })
    let view = await manager.get(bot.id)
    expect(view.needsYouCount).toBe(0)
    expect(view.status).toBe('idle')

    // Retrying via retry_of runs cleanly with needsYouCount=0.
    const r2 = await manager.dispatch({ botId: bot.id, ...work('Deploy check', r1.id) })
    view = await manager.get(bot.id)
    expect(view.needsYouCount).toBe(0)
    expect(view.status).toBe('running')

    // Second attempt fails again: still does not turn the Bot into needs_you.
    await manager.onLocalSessionUpdate({
      sessionId: r2.sessionId!,
      status: 'failed',
      permissionCount: 0,
      error: 'Network timeout #2',
    })
    view = await manager.get(bot.id)
    expect(view.needsYouCount).toBe(0)
    expect(view.status).toBe('idle')

    // Third attempt succeeds; an unrelated unretried failure alongside a running task keeps status=running.
    const r3 = await manager.dispatch({ botId: bot.id, ...work('Deploy check', r2.id) })
    await manager.onLocalSessionUpdate({
      sessionId: r3.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: Date.now(),
    })
    const unretried = await manager.dispatch({ botId: bot.id, ...work('Unretried task') })
    await manager.onLocalSessionUpdate({
      sessionId: unretried.sessionId!,
      status: 'failed',
      permissionCount: 0,
      error: 'Still broken',
    })
    const concurrent = await manager.dispatch({ botId: bot.id, ...work('Active follow-up') })
    view = await manager.get(bot.id)
    expect(view.needsYouCount).toBe(0)
    expect(view.activeCount).toBe(1)
    expect(view.status).toBe('running')

    await manager.onLocalSessionUpdate({
      sessionId: concurrent.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: Date.now(),
    })
    view = await manager.get(bot.id)
    expect(view.needsYouCount).toBe(0)
    expect(view.activeCount).toBe(0)
    expect(view.status).toBe('idle')

    // Restart recovery preserves needsYouCount=0 for unarchived failures.
    await manager.dispose()
    manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      remote: async (): Promise<BotRemoteAnswer> => ({ ok: true, data: [] }),
      emit: () => {},
      log: () => {},
      reportDebounceMs: 5,
    })
    await manager.load()
    view = await manager.get(bot.id)
    expect(view.needsYouCount).toBe(0)
    expect(view.status).toBe('idle')
  })
})

describe('Bot terminal and archived request guard (#3681)', () => {
  let tmpDir: string
  let sessions: ReturnType<typeof makeFakeSessionBridge>
  let manager: BotManager
  let clock: number
  let remoteHandler: (call: BotRemoteCall) => Promise<BotRemoteAnswer>

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3681-'))
    sessions = makeFakeSessionBridge()
    clock = 1_700_000_000_000
    remoteHandler = async (call): Promise<BotRemoteAnswer> => {
      if (call.kind === 'list_targets') {
        return {
          ok: true,
          data: [
            {
              hostId: 'devbox',
              name: 'DevBox',
              platform: 'linux',
              online: true,
              self: false,
              projects: [{ path: '/srv/app', name: 'app' }],
              agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
              load: null,
            } satisfies BotHostTarget,
          ],
        }
      }
      if (call.kind === 'dispatch_session') {
        return { ok: true, data: { sessionId: 'remote-work-1', branch: 'main' } }
      }
      if (call.kind === 'read_session_reply') {
        return { ok: true, data: 'Remote reply' }
      }
      if (call.kind === 'send_session') {
        return { ok: true, data: null }
      }
      return { ok: true, data: null }
    }
    manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      remote: (call) => remoteHandler(call),
      emit: () => {},
      log: () => {},
      now: () => clock,
      reportDebounceMs: 5,
    })
    await manager.load()
  })

  afterEach(async () => {
    await manager.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  async function makeBot() {
    return manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      roleMarkdown: 'Run tasks.',
      grants: [
        { kind: 'computer', hostId: null, level: 'commands' },
        { kind: 'computer', hostId: 'devbox', level: 'commands' },
      ],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 5 },
    })
  }

  it('does not resurrect delivered, failed, or cancelled requests on manual follow-ups while still syncing branch and archivedAt', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Run three tasks' })

    const deliveredReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Delivered task',
      prompt: 'Finish task A',
    })
    sessions.repliesBySession.set(deliveredReq.sessionId!, 'Initial summary A')
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: deliveredReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(1)
      },
      { timeout: 10_000 },
    )
    const initialDelivered = (await manager.workOf(bot.id)).find((r) => r.id === deliveredReq.id)!
    expect(initialDelivered.status).toBe('delivered')
    expect(initialDelivered.summary).toBe('Initial summary A')
    expect(initialDelivered.endedAt).toBe(clock)

    // Clear unread so we can verify manual follow-ups do not re-trigger unread notifications.
    await manager.show(bot.id, 'port-1')
    await manager.show(null, 'port-1')
    expect((await manager.get(bot.id)).unread).toBe(false)

    // User opens the delivered work session directly and chats through a full manual turn.
    sessions.repliesBySession.set(deliveredReq.sessionId!, 'Manual follow-up reply')
    clock += 5_000
    for (const update of [
      { status: 'starting', permissionCount: 0 },
      { status: 'running', permissionCount: 0 },
      { status: 'awaiting_permission', permissionCount: 1 },
      { status: 'running', permissionCount: 0, branch: 'feat/manual-branch' },
      { status: 'ready', permissionCount: 0, branch: 'feat/manual-branch' },
      { status: 'failed', permissionCount: 0, error: 'Manual error' },
      { status: 'closed', permissionCount: 0, archivedAt: clock + 500 },
    ]) {
      await manager.onLocalSessionUpdate({
        sessionId: deliveredReq.sessionId!,
        ...update,
      })
    }
    await new Promise((resolve) => setTimeout(resolve, 30))

    const afterManual = (await manager.workOf(bot.id)).find((r) => r.id === deliveredReq.id)!
    expect(afterManual.status).toBe('delivered')
    expect(afterManual.summary).toBe('Initial summary A')
    expect(afterManual.error).toBeNull()
    expect(afterManual.endedAt).toBe(initialDelivered.endedAt)
    expect(afterManual.branch).toBe('feat/manual-branch')
    expect(afterManual.archivedAt).toBe(clock + 500)
    expect((await manager.get(bot.id)).unread).toBe(false)
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(1)

    // Failed and cancelled requests also stay terminal across passive local/remote session updates.
    const failedReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'devbox',
      projectPath: '/srv/app',
      title: 'Remote failing task',
      prompt: 'Fail remote',
    })
    clock += 1_000
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'devbox',
      sessionId: failedReq.sessionId!,
      status: 'failed',
      permissionCount: 0,
      error: 'Initial remote failure',
    })
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(2)
      },
      { timeout: 10_000 },
    )
    const initialFailed = (await manager.workOf(bot.id)).find((r) => r.id === failedReq.id)!
    await manager.show(bot.id, 'port-1')
    await manager.show(null, 'port-1')

    clock += 2_000
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'devbox',
      sessionId: failedReq.sessionId!,
      status: 'running',
      permissionCount: 0,
      branch: 'fix/remote-manual',
    })
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'devbox',
      sessionId: failedReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await new Promise((resolve) => setTimeout(resolve, 30))

    const afterRemoteManual = (await manager.workOf(bot.id)).find((r) => r.id === failedReq.id)!
    expect(afterRemoteManual.status).toBe('failed')
    expect(afterRemoteManual.error).toBe('Initial remote failure')
    expect(afterRemoteManual.endedAt).toBe(initialFailed.endedAt)
    expect(afterRemoteManual.branch).toBe('fix/remote-manual')
    expect((await manager.get(bot.id)).unread).toBe(false)
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(2)

    const cancelledReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Cancelled task',
      prompt: 'Cancel me',
    })
    await manager.cancelRequest(cancelledReq.id)
    await manager.onLocalSessionUpdate({
      sessionId: cancelledReq.sessionId!,
      status: 'running',
      permissionCount: 0,
    })
    await manager.onLocalSessionUpdate({
      sessionId: cancelledReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await new Promise((resolve) => setTimeout(resolve, 30))

    const afterCancelManual = (await manager.workOf(bot.id)).find((r) => r.id === cancelledReq.id)!
    expect(afterCancelManual.status).toBe('cancelled')
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(2)
  })

  it('does not transition or report on archived requests during passive session updates', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Start archived task' })

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Archived running task',
      prompt: 'Work on it',
    })
    expect(req.status).toBe('running')

    // Archive while running (e.g. user archived or detached the request).
    await manager.archiveRequest(req.id)
    const archivedReq = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
    expect(archivedReq.archivedAt).not.toBeNull()

    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'running',
      permissionCount: 0,
      branch: 'feat/after-archive',
    })
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await new Promise((resolve) => setTimeout(resolve, 30))

    const afterArchivedUpdates = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
    expect(afterArchivedUpdates.status).toBe('running')
    expect(afterArchivedUpdates.endedAt).toBeNull()
    expect(afterArchivedUpdates.branch).toBe('feat/after-archive')
    expect((await manager.get(bot.id)).unread).toBe(false)
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(0)

    // Archiving a running work session directly via session update syncs archivedAt without
    // transitioning to delivered or scheduling a report.
    const sidebarArchivedReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Sidebar archived task',
      prompt: 'Work on sidebar task',
    })
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: sidebarArchivedReq.sessionId!,
      status: 'closed',
      permissionCount: 0,
      archivedAt: clock,
    })
    await new Promise((resolve) => setTimeout(resolve, 30))

    const afterSidebarArchive = (await manager.workOf(bot.id)).find(
      (r) => r.id === sidebarArchivedReq.id,
    )!
    expect(afterSidebarArchive.status).toBe('running')
    expect(afterSidebarArchive.archivedAt).toBe(clock)
    expect(afterSidebarArchive.endedAt).toBeNull()
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(0)
  })

  it('re-arms a terminal request in sendToWorkSession before dispatch, handles fast completion, and rolls back on failure', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Run follow-up flow' })

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Follow-up task',
      prompt: 'Step 1',
    })
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'failed',
      permissionCount: 0,
      error: 'Transient failure',
    })
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(1)
      },
      { timeout: 10_000 },
    )
    const failedBefore = { ...(await manager.workOf(bot.id)).find((r) => r.id === req.id)! }
    expect(failedBefore.status).toBe('failed')
    expect(failedBefore.error).toBe('Transient failure')
    expect(failedBefore.endedAt).toBe(clock)

    // 1. Send failure rolls back status, endedAt, error, and updatedAt cleanly.
    vi.mocked(sessions.bridge.sendMessage).mockRejectedValueOnce(new Error('Session closed'))
    clock += 500
    await expect(manager.sendToWorkSession(req.id, 'Retry please')).rejects.toThrow(
      /Session closed/,
    )
    const afterFailedSend = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
    expect(afterFailedSend.status).toBe('failed')
    expect(afterFailedSend.error).toBe('Transient failure')
    expect(afterFailedSend.endedAt).toBe(failedBefore.endedAt)
    expect(afterFailedSend.updatedAt).toBe(failedBefore.updatedAt)

    // 2. Normal follow-up re-arms before sendMessage and delivers a fresh report on completion.
    let statusDuringSend: string | null = null
    let endedAtDuringSend: number | null | undefined
    let errorDuringSend: string | null | undefined
    const origSend = sessions.bridge.sendMessage
    vi.mocked(sessions.bridge.sendMessage).mockImplementationOnce(
      async (sessionId, content, opts) => {
        const current = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
        statusDuringSend = current.status
        endedAtDuringSend = current.endedAt
        errorDuringSend = current.error
        await origSend(sessionId, content, opts)
      },
    )
    clock += 1_000
    const rearmed = await manager.sendToWorkSession(req.id, 'Step 2')
    expect(statusDuringSend).toBe('running')
    expect(endedAtDuringSend).toBeNull()
    expect(errorDuringSend).toBeNull()
    expect(rearmed.status).toBe('running')
    expect(rearmed.endedAt).toBeNull()
    expect(rearmed.error).toBeNull()

    sessions.repliesBySession.set(req.sessionId!, 'Step 2 complete')
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
    })
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(2)
      },
      { timeout: 10_000 },
    )
    const deliveredStep2 = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
    expect(deliveredStep2.status).toBe('delivered')
    expect(deliveredStep2.summary).toBe('Step 2 complete')
    expect(deliveredStep2.error).toBeNull()

    // 3. Fast completion firing before sendMessage resolves is accepted and not overwritten back to running.
    sessions.repliesBySession.set(req.sessionId!, 'Step 3 fast complete')
    vi.mocked(sessions.bridge.sendMessage).mockImplementationOnce(
      async (sessionId, content, opts) => {
        await origSend(sessionId, content, opts)
        clock += 100
        await manager.onLocalSessionUpdate({
          sessionId,
          status: 'ready',
          permissionCount: 0,
          lastTurnEndedAt: clock,
        })
      },
    )
    const afterFast = await manager.sendToWorkSession(req.id, 'Step 3')
    expect(afterFast.status).toBe('delivered')
    expect(afterFast.summary).toBe('Step 3 fast complete')
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(3)
      },
      { timeout: 10_000 },
    )

    // 4. Archived requests cannot be re-armed via sendToWorkSession.
    await manager.archiveRequest(req.id)
    await expect(manager.sendToWorkSession(req.id, 'After archive')).rejects.toThrow(/archived/i)

    // 5. Remote send_session failure also rolls back status, endedAt, error, and updatedAt cleanly.
    const remoteReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'devbox',
      projectPath: '/srv/app',
      title: 'Remote follow-up',
      prompt: 'Run remote',
    })
    clock += 1_000
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'devbox',
      sessionId: remoteReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    const remoteBefore = { ...(await manager.workOf(bot.id)).find((r) => r.id === remoteReq.id)! }
    expect(remoteBefore.status).toBe('delivered')
    const prevRemoteHandler = remoteHandler
    remoteHandler = async (call) =>
      call.kind === 'send_session'
        ? { ok: false, code: 'offline', message: 'DevBox is offline' }
        : prevRemoteHandler(call)
    clock += 500
    await expect(manager.sendToWorkSession(remoteReq.id, 'Follow up remote')).rejects.toThrow(
      /DevBox is offline/,
    )
    const remoteAfterFail = (await manager.workOf(bot.id)).find((r) => r.id === remoteReq.id)!
    expect(remoteAfterFail.status).toBe('delivered')
    expect(remoteAfterFail.endedAt).toBe(remoteBefore.endedAt)
    expect(remoteAfterFail.error).toBe(remoteBefore.error)
    expect(remoteAfterFail.updatedAt).toBe(remoteBefore.updatedAt)
  })

  it('ignores stale prior-turn ready updates after rework rearm until the new turn runs or ends after rearm (#5801)', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Run rework guard flow' })

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Rework task',
      prompt: 'Turn 1',
    })
    const turn1EndedAt = (clock += 1_000)
    sessions.repliesBySession.set(req.sessionId!, 'Turn 1 complete')
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: turn1EndedAt,
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(1)
      },
      { timeout: 10_000 },
    )

    // Rearm for follow-up work; simulate the new user entry having no assistant reply yet.
    clock += 1_000
    sessions.repliesBySession.set(req.sessionId!, null)
    const rearm = await manager.rearmForRework(null, req.sessionId!)
    expect(rearm).not.toBeNull()

    // Stale ready updates arriving before openTurn (prior timestamp, null, or omitted) must not
    // mark the request delivered with summary: null or fire a stale completion report.
    for (const staleUpdate of [
      {
        status: 'ready',
        permissionCount: 0,
        workPending: false,
        lastTurnEndedAt: turn1EndedAt,
        lastTurnReason: 'end_turn' as const,
      },
      {
        status: 'ready',
        permissionCount: 0,
        workPending: false,
        lastTurnEndedAt: null,
        lastTurnReason: null,
      },
      {
        status: 'ready',
        permissionCount: 0,
        workPending: false,
      },
    ]) {
      await manager.onLocalSessionUpdate({
        sessionId: req.sessionId!,
        ...staleUpdate,
      })
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
    const stillRunning = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
    expect(stillRunning.status).toBe('running')
    expect(stillRunning.endedAt).toBeNull()
    expect(stillRunning.summary).toBeNull()
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(1)

    // Rollback must still work cleanly if delivery fails after stale ready updates arrived.
    await rearm!.rollback()
    const rolledBack = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
    expect(rolledBack.status).toBe('delivered')
    expect(rolledBack.summary).toBe('Turn 1 complete')
    expect(rolledBack.endedAt).toBe(turn1EndedAt)

    // Re-arm again, ignore stale ready, then enter running and finish Turn 2 cleanly.
    clock += 500
    const secondRearm = await manager.rearmForRework(null, req.sessionId!)
    expect(secondRearm).not.toBeNull()
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: turn1EndedAt,
      lastTurnReason: 'end_turn',
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)?.status).toBe('running')

    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'running',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: null,
      lastTurnReason: null,
    })
    clock += 1_000
    sessions.repliesBySession.set(req.sessionId!, 'Turn 2 real summary')
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(2)
      },
      { timeout: 10_000 },
    )
    const deliveredTurn2 = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
    expect(deliveredTurn2.status).toBe('delivered')
    expect(deliveredTurn2.summary).toBe('Turn 2 real summary')
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')).at(-1)?.text,
    ).toContain('Turn 2 real summary')
  })

  it('rearms cancelled work after stop_session without reverting on stale cancelled ready and suppresses stale visibility reports (#5710)', async () => {
    const bot = await makeBot()
    const { sessionId: mainSessionId } = await manager.sendMain({
      botId: bot.id,
      text: 'Start and resume work',
    })

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Resumable Codex job',
      prompt: 'Initial attempt',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    const workSessionId = req.sessionId!

    // 1. stop_session cancels the work request.
    clock += 1_000
    const stopId = manager.beginSessionStop({
      callerSessionId: mainSessionId,
      targetHostId: null,
      sessionId: workSessionId,
      cascade: true,
    })
    await manager.finishSessionStop({
      stopId,
      callerSessionId: mainSessionId,
      targetHostId: null,
      sessionIds: [workSessionId],
      cascade: true,
    })
    const stoppedAt = clock
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)?.status).toBe('cancelled')

    // 2. Resuming via send_message re-arms the cancelled request back to running.
    clock += 1_000
    const rearm = await manager.rearmForRework(null, workSessionId)
    expect(rearm).not.toBeNull()
    expect(manager.reportsWorkSessionTo(null, workSessionId, mainSessionId)).toBe(true)

    // Stale ready/cancelled summaries (e.g. addPrompt or set_session_visibility before openTurn)
    // must not revert the request to cancelled or replay a stale report.
    await manager.onLocalSessionUpdate({
      sessionId: workSessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: stoppedAt,
      lastTurnReason: 'cancelled',
    })
    manager.onWorkVisibilityChanged(workSessionId, 'project')
    await manager.onLocalSessionUpdate({
      sessionId: workSessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: null,
      lastTurnReason: 'cancelled',
    })
    await new Promise((resolve) => setTimeout(resolve, 25))
    const activeAfterStale = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
    expect(activeAfterStale.status).toBe('running')
    expect(activeAfterStale.visibility).toBe('project')
    expect(activeAfterStale.endedAt).toBeNull()
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(0)

    // 3. Resumed turn enters running, toggles visibility again, and finishes with a real report.
    await manager.onLocalSessionUpdate({
      sessionId: workSessionId,
      status: 'running',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: null,
      lastTurnReason: null,
    })
    manager.onWorkVisibilityChanged(workSessionId, 'bot_private')
    await manager.onLocalSessionUpdate({
      sessionId: workSessionId,
      status: 'running',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: null,
      lastTurnReason: null,
    })
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(0)

    clock += 2_000
    sessions.repliesBySession.set(workSessionId, 'Resumed run succeeded')
    await manager.onLocalSessionUpdate({
      sessionId: workSessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(1)
      },
      { timeout: 10_000 },
    )
    const completed = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
    expect(completed.status).toBe('delivered')
    expect(completed.summary).toBe('Resumed run succeeded')
    expect(
      sessions.sent.find((s) => s.kettu && s.text.includes('[Bot work report'))?.text,
    ).toContain('Resumed run succeeded')
  })

  it('skips remote target probes for local-only Bots, bounds slow remote preambles, deduplicates main creation, and emits bot.changed after sendMessage (#3736)', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3736-'))
    const localSessions = makeFakeSessionBridge()
    const order: string[] = []
    let listTargetsCalls = 0
    let nowMs = 10_000
    let remoteMode: 'fast' | 'hang' = 'fast'
    const remoteHost: BotHostTarget = {
      hostId: 'remote-1',
      name: 'Build Server',
      platform: 'linux',
      online: true,
      self: false,
      projects: [{ path: '/srv/app', name: 'app' }],
      agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
      load: null,
    }
    const localEvents: HostEvent[] = []
    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'MacBook',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: localSessions.bridge,
      remote: async (call) => {
        if (call.kind === 'list_targets') {
          listTargetsCalls += 1
          if (remoteMode === 'hang') {
            return new Promise<BotRemoteAnswer>(() => {})
          }
          return { ok: true, data: [remoteHost] }
        }
        return { ok: true, data: null }
      },
      emit: (event) => {
        localEvents.push(event)
        if (event.type === 'bot.changed') {
          order.push(`bot.changed:${event.bot.mainSessionId ?? 'null'}`)
        }
      },
      log: () => {},
      now: () => nowMs,
      preambleRemoteTimeoutMs: 40,
    })

    try {
      // 1. Local-only Bot preamble never queries remote hosts.
      const localBot = await mgr.create({
        name: 'Local Bot',
        handle: 'localbot',
        agentId: 'claude-code',
        grants: [{ kind: 'computer', hostId: null, level: 'write' }],
      })
      const localPreamble = await mgr.mainContextPreamble(localBot.id)
      expect(localPreamble).toContain('MacBook')
      expect(listTargetsCalls).toBe(0)

      // 2. Remote-authorized Bot caches warm remote targets within TTL and falls back cleanly on timeout.
      const remoteBot = await mgr.create({
        name: 'Remote Bot',
        handle: 'remotebot',
        agentId: 'claude-code',
        grants: [
          { kind: 'computer', hostId: null, level: 'write' },
          { kind: 'computer', hostId: 'remote-1', level: 'write' },
        ],
      })
      const firstRemotePreamble = await mgr.mainContextPreamble(remoteBot.id)
      expect(firstRemotePreamble).toContain('Build Server')
      expect(listTargetsCalls).toBe(1)

      // Within the 30s cache TTL, a second preamble reuses the warm cache with zero extra RPCs.
      nowMs += 5_000
      const cachedPreamble = await mgr.mainContextPreamble(remoteBot.id)
      expect(cachedPreamble).toContain('Build Server')
      expect(listTargetsCalls).toBe(1)

      // Past TTL with a hanging remote bridge, preamble resolves within the timeout using cached targets.
      nowMs += 35_000
      remoteMode = 'hang'
      const fallbackPreamble = await mgr.mainContextPreamble(remoteBot.id)
      expect(fallbackPreamble).toContain('Build Server')
      expect(listTargetsCalls).toBe(2)

      // 3. Concurrent ensureMainSession calls deduplicate into a single createMainSession call.
      let releaseCreate!: () => void
      vi.mocked(localSessions.bridge.createMainSession).mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          releaseCreate = resolve
        })
        return { sessionId: 'main-dedup-1' }
      })
      const p1 = mgr.ensureMainSession(remoteBot.id, 'First')
      const p2 = mgr.ensureMainSession(remoteBot.id, 'Second')
      await vi.waitFor(() => expect(releaseCreate).toBeDefined())
      releaseCreate()
      const [id1, id2] = await Promise.all([p1, p2])
      expect(id1).toBe('main-dedup-1')
      expect(id2).toBe('main-dedup-1')
      expect(localSessions.bridge.createMainSession).toHaveBeenCalledTimes(1)

      // 4. First sendMain emits bot.changed only after sendMessage delivers the first prompt.
      order.length = 0
      vi.mocked(localSessions.bridge.sendMessage).mockImplementationOnce(async (sessionId) => {
        order.push(`sendMessage:${sessionId}`)
      })
      const res = await mgr.sendMain({ botId: localBot.id, text: 'Hello Bot' })
      expect(order).toEqual([`sendMessage:${res.sessionId}`, `bot.changed:${res.sessionId}`])
      expect(localEvents.filter((e) => e.type === 'bot.changed').length).toBeGreaterThan(0)
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('BotManager disposal and teardown (#3725)', () => {
  it('stops in-flight background queue drain from writing to state/ after dispose()', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3725-'))
    const sessions = makeFakeSessionBridge()
    let releaseSecondWork: ((result: { sessionId: string; branch: string | null }) => void) | null =
      null
    let secondWorkStarted!: () => void
    const secondWorkGate = new Promise<void>((resolve) => {
      secondWorkStarted = resolve
    })
    const origCreateWork = sessions.bridge.createWorkSession
    let workCalls = 0
    sessions.bridge.createWorkSession = async (params) => {
      workCalls++
      if (workCalls === 1) return origCreateWork(params)
      secondWorkStarted()
      return new Promise((resolve) => {
        releaseSecondWork = resolve
      })
    }

    const localManager = new BotManager({
      userDataPath: dir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
      reportDebounceMs: 10,
    })

    try {
      await localManager.load()
      const bot = await localManager.create({
        name: 'Drain Bot',
        handle: 'drainbot',
        agentId: 'claude-code',
        grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 1 },
      })
      const first = await localManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'First',
        prompt: 'First',
      })
      const second = await localManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Second',
        prompt: 'Second',
      })
      expect(second.status).toBe('queued')

      // Completing the first request kicks off drainQueue() in the background.
      await localManager.onLocalSessionUpdate({
        sessionId: first.sessionId!,
        status: 'ready',
        permissionCount: 0,
      })
      await secondWorkGate

      // Dispose finishes and the test removes the temp folder while drainQueue() is still suspended.
      await localManager.dispose()
      await rm(dir, { recursive: true, force: true })

      // When the suspended work creation resolves afterward, nothing may write back into state/.
      releaseSecondWork!({ sessionId: 'work-late', branch: null })
      await new Promise((resolve) => setTimeout(resolve, 40))

      await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await localManager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('flushes runtime state once across concurrent dispose() calls without firing report timers', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3725-rt-'))
    const sessions = makeFakeSessionBridge()
    const localManager = new BotManager({
      userDataPath: dir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
      reportDebounceMs: 1,
    })

    try {
      await localManager.load()
      const bot = await localManager.create({
        name: 'Flush Bot',
        handle: 'flushbot',
        agentId: 'claude-code',
        grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
      })
      await localManager.sendMain({ botId: bot.id, text: 'Start' })
      const req = await localManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Check',
        prompt: 'Check',
      })
      const sentBefore = sessions.sent.length
      await localManager.onLocalSessionUpdate({
        sessionId: req.sessionId!,
        status: 'ready',
        permissionCount: 0,
      })

      // Concurrent dispose() calls must all wait for the runtime flush and cancel the 1ms report timer.
      await Promise.all([localManager.dispose(), localManager.dispose()])
      const runtime = JSON.parse(
        await readFile(path.join(dir, 'state', 'bots-runtime.json'), 'utf8'),
      ) as { pendingReports: Record<string, string[]> }
      expect(runtime.pendingReports[bot.id]).toEqual([req.id])

      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(sessions.sent.length).toBe(sentBefore)
    } finally {
      await localManager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('Bot folder work restart and dropped report guards (#3753)', () => {
  let tmpDir: string
  let sessions: ReturnType<typeof makeFakeSessionBridge>
  let clock: number
  let workStates: Map<string, BotWorkSessionState>
  let channelReplies: Array<{ event: string; payload: unknown }>
  const managers: BotManager[] = []

  function makeManager(): BotManager {
    const bridge: BotSessionBridge = {
      ...sessions.bridge,
      workState: (sessionId) => workStates.get(sessionId) ?? null,
    }
    const made = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: bridge,
      channelPlugins: {
        installedChannels: () => [
          {
            channelKey: 'plugin:chat:main',
            pluginId: 'chat',
            pluginName: 'Chat',
            pluginTitle: 'Chat',
            pluginIcon: null,
            channel: {
              id: 'main',
              title: { en: 'Chat' },
              shortLabel: 'CH',
              // A chat plugin without per-Bot connections does not run, so this one is a shared app.
              capabilities: { sharedApp: true },
            },
            permissions: [],
            missingRequiredSettings: [],
          },
        ],
        deliver: async (_pluginId, _trigger, event, payload) => {
          if (event === 'botChannel.reply') channelReplies.push({ event, payload })
        },
        hook: async () => [],
      },
      emit: () => {},
      log: () => {},
      now: () => clock,
      reportDebounceMs: 5,
    })
    managers.push(made)
    return made
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3753-'))
    sessions = makeFakeSessionBridge()
    clock = 1_000_000
    workStates = new Map()
    channelReplies = []
  })

  afterEach(async () => {
    for (const made of managers.splice(0)) await made.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('reports folder work to channel and main once when the host restarts between folder turn end and project work end', async () => {
    const first = makeManager()
    await first.load()
    const bot = await first.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      channels: {
        'plugin:chat:main': { enabled: true, replyMode: 'auto', replyLength: 'summary' },
      },
    })
    await first.sendMain({ botId: bot.id, text: 'Standing by' })

    const folder = await first.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      title: 'Triage alert',
      prompt: 'Investigate the outage',
      workspace: true,
      source: {
        kind: 'channel',
        channelKey: 'plugin:chat:main',
        chatId: 'room-1',
        threadId: 'thread-1',
        messageId: 'msg-1',
      },
    })
    const child = await first.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fix app bug',
      prompt: 'Fix the crash',
      parentSessionId: folder.sessionId!,
    })
    expect(child.parentRequestId).toBe(folder.id)

    // The folder session ends its first turn before the project work it started finishes.
    clock += 1_000
    const folderFirstEnd = clock
    sessions.repliesBySession.set(folder.sessionId!, 'Started investigating in app.')
    await first.onLocalSessionUpdate({
      sessionId: folder.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: folderFirstEnd,
    })
    expect((await first.workOf(bot.id)).find((r) => r.id === folder.id)?.status).toBe('running')
    await first.dispose()

    // Host restarts while the folder session is idle and the child project work is still running.
    clock += 5_000
    workStates.set(folder.sessionId!, {
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: folderFirstEnd,
      workPending: false,
    })
    workStates.set(child.sessionId!, {
      status: 'running',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      workPending: false,
    })

    const second = makeManager()
    await second.load()
    await new Promise((resolve) => setTimeout(resolve, 30))

    const afterRestart = await second.workOf(bot.id)
    expect(afterRestart.find((r) => r.id === child.id)?.parentRequestId).toBe(folder.id)
    expect(afterRestart.find((r) => r.id === folder.id)?.status).toBe('running')
    // Restarting while waiting on open child work must not spuriously resume or report the folder work.
    expect(sessions.sent.some((s) => s.sessionId === folder.sessionId)).toBe(false)
    expect(channelReplies).toHaveLength(0)
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(0)

    // An extra idle update for the folder session while child work still runs keeps it running.
    await second.onLocalSessionUpdate({
      sessionId: folder.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: folderFirstEnd,
    })
    expect((await second.workOf(bot.id)).find((r) => r.id === folder.id)?.status).toBe('running')

    // Child project work finishes and reports back to the folder session (never directly to main).
    clock += 1_000
    sessions.repliesBySession.set(child.sessionId!, 'Fixed the null dereference.')
    await second.onLocalSessionUpdate({
      sessionId: child.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
    })
    expect((await second.workOf(bot.id)).find((r) => r.id === child.id)?.status).toBe('delivered')
    expect(sessions.reports).toHaveLength(1)
    expect(sessions.reports[0]).toMatchObject({ sessionId: folder.sessionId })

    // Folder session wakes, summarizes, and finishes (even under concurrent session updates).
    clock += 1_000
    sessions.repliesBySession.set(folder.sessionId!, 'Outage fixed in app.')
    await Promise.all([
      second.onLocalSessionUpdate({
        sessionId: folder.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: clock,
      }),
      second.onLocalSessionUpdate({
        sessionId: folder.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: clock,
      }),
    ])
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(1)
      },
      { timeout: 10_000 },
    )
    await new Promise((resolve) => setTimeout(resolve, 25))

    const doneFolder = (await second.workOf(bot.id)).find((r) => r.id === folder.id)!
    expect(doneFolder.status).toBe('delivered')
    expect(doneFolder.summary).toBe('Outage fixed in app.')
    expect(channelReplies).toHaveLength(1)
    const mainReports = sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report'))
    expect(mainReports).toHaveLength(1)
    expect(mainReports[0]!.text).toContain(folder.id)
    expect(mainReports[0]!.text).not.toContain(child.id)
  })

  it('finishes folder work when the report back to the folder session is dropped at its report limit', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
    })
    await manager.sendMain({ botId: bot.id, text: 'Monitor builds' })

    const folder = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      title: 'Triage builds',
      prompt: 'Check both jobs',
      workspace: true,
    })
    const firstChild = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Job 1',
      prompt: 'Run job 1',
      parentSessionId: folder.sessionId!,
    })
    const secondChild = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Job 2',
      prompt: 'Run job 2',
      parentSessionId: folder.sessionId!,
    })

    // Folder session ends its turn while both child jobs are running.
    sessions.repliesBySession.set(folder.sessionId!, 'Dispatched both build checks.')
    workStates.set(folder.sessionId!, {
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: clock,
      workPending: false,
    })
    await manager.onLocalSessionUpdate({
      sessionId: folder.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === folder.id)?.status).toBe('running')

    // Report delivery returns false (e.g. session hit its report limit).
    vi.mocked(sessions.bridge.deliverReport!).mockResolvedValue(false)

    // First child ends: second child is still open, so folder work stays running.
    await manager.onLocalSessionUpdate({
      sessionId: firstChild.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === folder.id)?.status).toBe('running')

    // Last child ends and its report is dropped: folder work must settle instead of staying running.
    await manager.onLocalSessionUpdate({
      sessionId: secondChild.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    const settled = (await manager.workOf(bot.id)).find((r) => r.id === folder.id)!
    expect(settled.status).toBe('delivered')
    expect(settled.summary).toBe('Dispatched both build checks.')
    expect(settled.endedAt).not.toBeNull()
    await vi.waitFor(() => {
      expect(sessions.sent.filter((s) => s.kettu && s.text.includes(folder.id))).toHaveLength(1)
    })

    // If the folder session itself is still actively running when a dropped report arrives,
    // wait for that turn to finish before settling the folder work.
    const busyFolder = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      title: 'Still working',
      prompt: 'Start child while still thinking',
      workspace: true,
    })
    const quickChild = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Quick child',
      prompt: 'Fast check',
      parentSessionId: busyFolder.sessionId!,
    })
    workStates.set(busyFolder.sessionId!, {
      status: 'running',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      workPending: false,
    })
    await manager.onLocalSessionUpdate({
      sessionId: quickChild.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === busyFolder.id)?.status).toBe(
      'running',
    )

    workStates.set(busyFolder.sessionId!, {
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: clock + 100,
      workPending: false,
    })
    await manager.onLocalSessionUpdate({
      sessionId: busyFolder.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === busyFolder.id)?.status).toBe(
      'delivered',
    )
  })

  it('finishes folder work without staying running when the folder session was archived', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 2 },
    })
    await manager.sendMain({ botId: bot.id, text: 'Start work' })

    // Case 1: folder session archived via session update before its child work finishes.
    const folderA = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      title: 'Archived folder A',
      prompt: 'Check app',
      workspace: true,
    })
    const childA = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Child A',
      prompt: 'Work A',
      parentSessionId: folderA.sessionId!,
    })
    await manager.onLocalSessionUpdate({
      sessionId: folderA.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: folderA.sessionId!,
      status: 'closed',
      permissionCount: 0,
      archivedAt: clock,
    })
    await manager.onLocalSessionUpdate({
      sessionId: childA.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    const doneA = (await manager.workOf(bot.id)).find((r) => r.id === folderA.id)!
    expect(doneA.status).toBe('cancelled')
    expect(doneA.archivedAt).toBe(clock)
    expect(doneA.endedAt).not.toBeNull()

    // Case 2: deliverReport drops because SessionManager already archived the session
    // before onLocalSessionUpdate synced archivedAt.
    const folderB = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      title: 'Archived folder B',
      prompt: 'Check app again',
      workspace: true,
    })
    const childB = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Child B',
      prompt: 'Work B',
      parentSessionId: folderB.sessionId!,
    })
    await manager.onLocalSessionUpdate({
      sessionId: folderB.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    clock += 1_000
    vi.mocked(sessions.bridge.deliverReport!).mockResolvedValueOnce(false)
    workStates.set(folderB.sessionId!, {
      status: 'closed',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: clock - 500,
      workPending: false,
      archivedAt: clock,
    })
    await manager.onLocalSessionUpdate({
      sessionId: childB.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    const doneB = (await manager.workOf(bot.id)).find((r) => r.id === folderB.id)!
    expect(doneB.status).toBe('cancelled')
    expect(doneB.archivedAt).toBe(clock)
    expect(doneB.endedAt).not.toBeNull()

    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(0)

    // Both concurrency slots were freed, so new work runs immediately instead of queueing.
    const next = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fresh work',
      prompt: 'Run now',
    })
    expect(next.status).toBe('running')
  })
})

describe('Bot work host-restart reconciliation for waitingBackground, waiting_user, paused, and orphaned work (#3851)', () => {
  let tmpDir: string
  let sessions: ReturnType<typeof makeFakeSessionBridge>
  let clock: number
  let workStates: Map<string, BotWorkSessionState>
  const managers: BotManager[] = []

  function makeManager(): BotManager {
    const bridge: BotSessionBridge = {
      ...sessions.bridge,
      workState: (sessionId) => workStates.get(sessionId) ?? null,
    }
    const made = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: bridge,
      emit: () => {},
      log: () => {},
      now: () => clock,
      reportDebounceMs: 5,
    })
    managers.push(made)
    return made
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3851-'))
    sessions = makeFakeSessionBridge()
    clock = 2_000_000
    workStates = new Map()
  })

  afterEach(async () => {
    for (const made of managers.splice(0)) await made.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('resumes waitingBackground bot_work once with a background prompt, and holds when paused or awaiting user approval', async () => {
    const first = makeManager()
    await first.load()
    const bot = await first.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
    })
    await first.sendMain({ botId: bot.id, text: 'Monitor tasks' })

    const bgReq = await first.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Background job',
      prompt: 'Run async checks',
    })
    const approvalReq = await first.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Approval job',
      prompt: 'Edit config after confirmation',
    })
    // Simulate crash right after approvalReq requested permission, before BotManager saved waiting_user.
    expect(bgReq.status).toBe('running')
    expect(approvalReq.status).toBe('running')
    await first.dispose()

    // Restart host: bgReq was interrupted while waitingBackground (even with a prior turn end),
    // and approvalReq was interrupted while waitingForUser.
    clock += 5_000
    workStates.set(bgReq.sessionId!, {
      status: 'closed',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: clock + 1_000,
      workPending: false,
      interrupted: { at: clock - 1_000, reason: 'restart', waitingBackground: true },
    })
    workStates.set(approvalReq.sessionId!, {
      status: 'closed',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      workPending: false,
      interrupted: { at: clock - 1_000, reason: 'crash', waitingForUser: true },
    })

    const second = makeManager()
    await second.load()
    await vi.waitFor(async () => {
      const list = await second.workOf(bot.id)
      expect(list.find((r) => r.id === bgReq.id)?.interruptions).toBe(1)
      expect(list.find((r) => r.id === approvalReq.id)?.status).toBe('waiting_user')
    })

    const list2 = await second.workOf(bot.id)
    const settledBg = list2.find((r) => r.id === bgReq.id)!
    const settledApproval = list2.find((r) => r.id === approvalReq.id)!
    expect(settledBg.status).toBe('running')
    expect(settledBg.cutAt).toBeUndefined()
    const bgSent = sessions.sent.filter((s) => s.sessionId === bgReq.sessionId)
    expect(bgSent).toHaveLength(1)
    expect(bgSent[0]!.text).toContain('waiting on background tasks or subagents')

    // waitingForUser work must NEVER auto-resume; stays waiting_user even when opened or dismissed unfinished.
    expect(settledApproval.status).toBe('waiting_user')
    expect(settledApproval.interruptions).toBeUndefined()
    expect(sessions.sent.some((s) => s.sessionId === approvalReq.sessionId)).toBe(false)

    await second.onLocalSessionUpdate({
      sessionId: approvalReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: null,
      interrupted: { at: clock - 1_000, reason: 'crash', waitingForUser: true },
    })
    expect((await second.workOf(bot.id)).find((r) => r.id === approvalReq.id)?.status).toBe(
      'waiting_user',
    )

    // Dismissing without finishing (lastTurnEndedAt === null) also keeps waiting_user rather than delivering.
    await second.onLocalSessionUpdate({
      sessionId: approvalReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: null,
      interrupted: null,
    })
    expect((await second.workOf(bot.id)).find((r) => r.id === approvalReq.id)?.status).toBe(
      'waiting_user',
    )

    // Explicit user resume transitions waiting_user -> running -> delivered cleanly.
    await second.onLocalSessionUpdate({
      sessionId: approvalReq.sessionId!,
      status: 'running',
      permissionCount: 0,
      lastTurnEndedAt: null,
      interrupted: null,
    })
    expect((await second.workOf(bot.id)).find((r) => r.id === approvalReq.id)?.status).toBe(
      'running',
    )
    clock += 1_000
    await second.onLocalSessionUpdate({
      sessionId: approvalReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      interrupted: null,
    })
    expect((await second.workOf(bot.id)).find((r) => r.id === approvalReq.id)?.status).toBe(
      'delivered',
    )

    // Pause the Bot before another restart while a running work request is active: must wait_user without auto-resuming.
    const pausedReq = await second.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Paused job',
      prompt: 'Work before pause',
    })
    await second.setPaused(bot.id, true)
    await second.dispose()

    clock += 5_000
    workStates.set(pausedReq.sessionId!, {
      status: 'closed',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      workPending: false,
      interrupted: { at: clock - 1_000, reason: 'restart' },
    })
    // Mark bgReq as finished so only pausedReq is cut off.
    workStates.set(bgReq.sessionId!, {
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: clock + 500,
      workPending: false,
    })

    const sentBeforeThird = sessions.sent.length
    const third = makeManager()
    await third.load()
    await vi.waitFor(async () => {
      const list = await third.workOf(bot.id)
      expect(list.find((r) => r.id === pausedReq.id)?.status).toBe('waiting_user')
    })
    expect(
      sessions.sent.slice(sentBeforeThird).some((s) => s.sessionId === pausedReq.sessionId),
    ).toBe(false)
  })

  it('reconciles orphaned missing local sessions and settled waiting_user requests cleanly on startup', async () => {
    const first = makeManager()
    await first.load()
    const bot = await first.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 2 },
    })
    await first.sendMain({ botId: bot.id, text: 'Run work' })

    const orphanRunning = await first.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Orphan running',
      prompt: 'Task 1',
    })
    const orphanWaiting = await first.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Orphan waiting',
      prompt: 'Task 2',
    })
    await first.onLocalSessionUpdate({
      sessionId: orphanWaiting.sessionId!,
      status: 'awaiting_permission',
      permissionCount: 1,
      lastTurnEndedAt: null,
    })
    expect((await first.workOf(bot.id)).find((r) => r.id === orphanWaiting.id)?.status).toBe(
      'waiting_user',
    )
    await first.dispose()

    // Neither session exists in SessionManager after restart (workStates is empty -> workState returns null).
    clock += 5_000
    const second = makeManager()
    await second.load()
    await vi.waitFor(async () => {
      const list = await second.workOf(bot.id)
      expect(list.find((r) => r.id === orphanRunning.id)?.status).toBe('failed')
      expect(list.find((r) => r.id === orphanWaiting.id)?.status).toBe('failed')
    })

    // Both concurrency slots are freed immediately, so new work runs instead of queueing.
    const fresh = await second.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fresh task',
      prompt: 'Task 3',
    })
    expect(fresh.status).toBe('running')

    // Put fresh into waiting_user, then restart with its session already completed cleanly before restart.
    await second.onLocalSessionUpdate({
      sessionId: fresh.sessionId!,
      status: 'awaiting_permission',
      permissionCount: 1,
      lastTurnEndedAt: null,
    })
    await second.dispose()

    clock += 5_000
    workStates.set(fresh.sessionId!, {
      status: 'closed',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: clock - 1_000,
      workPending: false,
    })

    const third = makeManager()
    await third.load()
    await vi.waitFor(async () => {
      expect((await third.workOf(bot.id)).find((r) => r.id === fresh.id)?.status).toBe('delivered')
    })
  })
})

describe('Bot main-chat work report metadata (#3904)', () => {
  let tmpDir: string
  const managers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3904-'))
  })

  afterEach(async () => {
    for (const made of managers.splice(0)) await made.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('attaches structured from.ended report metadata to main-chat Bot work reports (single, remote failed, and coalesced batches)', async () => {
    const sessions = makeFakeSessionBridge()
    let clock = 1_764_200_000_000
    const remoteTargets: BotHostTarget[] = [
      {
        hostId: 'devbox',
        name: 'Linux Build Box',
        platform: 'linux',
        online: true,
        self: false,
        projects: [{ path: '/srv/app', name: 'app' }],
        agents: [
          { id: 'claude-code', name: 'Claude Code', ready: true, mcp: true },
          { id: 'codex', name: 'Codex', ready: true, mcp: true },
        ],
        load: null,
      },
    ]
    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [
        fakeAgent('claude-code', 'Claude Code', true),
        fakeAgent('codex', 'Codex', true),
      ],
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        if (call.kind === 'list_targets') return { ok: true, data: remoteTargets }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: `remote-${call.title}`, branch: null } }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      now: () => clock,
      reportDebounceMs: 250,
      log: () => {},
    })
    managers.push(manager)
    await manager.load()

    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' },
        { kind: 'project', hostId: 'devbox', path: '/srv/app', level: 'commands' },
      ],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
    })
    await manager.sendMain({ botId: bot.id, text: 'Run checks' })

    // 1. Single local completed work session carries its sessionId, title, agent name, and completedAt.
    const localReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Audit auth flow',
      prompt: 'Audit auth',
      agentId: 'codex',
    })
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: localReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(1)
      },
      { timeout: 10_000 },
    )
    const firstReport = sessions.sent.find((s) => s.kettu && s.text.includes('[Bot work report'))!
    expect(firstReport.from).toEqual({
      sessionId: localReq.sessionId,
      title: 'Audit auth flow',
      ended: {
        agent: 'Codex',
        stopReason: 'end_turn',
        completedAt: clock,
      },
    })

    // 2. Single remote failed work session includes host attribution and null stopReason.
    const remoteReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'devbox',
      projectPath: '/srv/app',
      title: 'Deploy staging',
      prompt: 'Deploy',
    })
    clock += 2_000
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'devbox',
      sessionId: remoteReq.sessionId!,
      status: 'failed',
      permissionCount: 0,
      error: 'SSH timeout',
    })
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(2)
      },
      { timeout: 10_000 },
    )
    const secondReport = sessions.sent.filter(
      (s) => s.kettu && s.text.includes('[Bot work report'),
    )[1]!
    expect(secondReport.from).toEqual({
      sessionId: remoteReq.sessionId,
      title: 'Deploy staging',
      hostId: 'devbox',
      hostName: 'Linux Build Box',
      ended: {
        agent: 'Claude Code',
        stopReason: null,
        completedAt: clock,
      },
    })

    // 3. Coalesced multi-item batch aggregates titles and falls back to the Bot name across agents.
    const batchA = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Lint API',
      prompt: 'Lint',
      agentId: 'claude-code',
    })
    const batchB = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Test web',
      prompt: 'Test',
      agentId: 'codex',
    })
    clock += 3_000
    await manager.onLocalSessionUpdate({
      sessionId: batchA.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await manager.onLocalSessionUpdate({
      sessionId: batchB.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(3)
      },
      { timeout: 10_000 },
    )
    const batchReport = sessions.sent.filter(
      (s) => s.kettu && s.text.includes('[Bot work report'),
    )[2]!
    expect(batchReport.from).toEqual({
      sessionId: '',
      title: 'Lint API, Test web',
      ended: {
        agent: 'Ops Bot',
        stopReason: 'end_turn',
        completedAt: clock,
      },
    })
  })
})

describe('Bot worktree allocation by permission level (#3902)', () => {
  let tmpDir: string
  const managers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3902-'))
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('allocates worktrees for write-capable local/remote/channel dispatches and runs read-only, workspace, and extra folders directly', async () => {
    const sessions = makeFakeSessionBridge()
    const userDataDir = path.join(tmpDir, 'userdata')
    const homeDir = path.join(tmpDir, 'home')
    const extraDir = path.join(homeDir, 'notes')
    await mkdir(userDataDir, { recursive: true })
    await mkdir(extraDir, { recursive: true })
    const remoteCalls: BotRemoteCall[] = []
    const remoteTargets: BotHostTarget[] = [
      {
        hostId: 'devbox',
        name: 'Linux Build Box',
        platform: 'linux',
        online: true,
        self: false,
        projects: [
          { path: '/srv/api', name: 'api' },
          { path: '/srv/readonly', name: 'readonly' },
        ],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: null,
      },
    ]
    const manager = new BotManager({
      userDataPath: userDataDir,
      platform: 'darwin',
      homeDir,
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings({ bots: { maxConcurrent: 20, allowAgentHandoff: true } }),
      projects: () => [
        { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 },
        { path: '/Users/dev/docs', name: 'docs', missing: false, lastOpenedAt: 1 },
      ],
      agents: () => [fakeAgent('codex', 'Codex', true)],
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') return { ok: true, data: remoteTargets }
        if (call.kind === 'dispatch_session') {
          return {
            ok: true,
            data: { sessionId: `remote-${call.title}`, branch: call.worktree ? 'kettu/wt' : null },
          }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: () => {},
    })
    managers.push(manager)
    await manager.load()

    const bot = await manager.create({
      name: 'Dev Bot',
      handle: 'dev',
      agentId: 'codex',
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'full' },
        { kind: 'project', hostId: null, path: '/Users/dev/docs', level: 'read' },
        { kind: 'folder', hostId: null, path: extraDir, level: 'write' },
        { kind: 'project', hostId: 'devbox', path: '/srv/api', level: 'commands' },
        { kind: 'project', hostId: 'devbox', path: '/srv/readonly', level: 'read' },
      ],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 10 },
    })

    // 1. Main-chat write-capable dispatch gets a worktree even when worktree is omitted or false.
    const writeReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fix login',
      prompt: 'Fix login bug',
      worktree: false,
    })
    expect(writeReq.worktree).toBe(true)
    expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
      projectPath: '/Users/dev/app',
      level: 'full',
      worktree: true,
    })

    // 2. Read-only project dispatch runs in the project folder even when caller passes worktree: true.
    const readGrantReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/docs',
      title: 'Inspect docs',
      prompt: 'Summarize docs',
      worktree: true,
    })
    expect(readGrantReq.worktree).toBe(false)
    expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
      projectPath: '/Users/dev/docs',
      level: 'read',
      worktree: false,
    })

    // 3. Explicit level: 'read' on a write-granted project runs in the project folder.
    const narrowedReadReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Review code',
      prompt: 'Review changes',
      level: 'read',
      worktree: true,
    })
    expect(narrowedReadReq.worktree).toBe(false)
    expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
      level: 'read',
      worktree: false,
    })

    // 4. Bot workspace and extra folders never request a worktree.
    const wsReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'Draft notes',
      prompt: 'Write draft',
      worktree: true,
    })
    expect(wsReq.worktree).toBe(false)

    const extraReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: extraDir,
      title: 'Edit extra folder',
      prompt: 'Update notes',
      worktree: true,
    })
    expect(extraReq.worktree).toBe(false)
    expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
      worktree: false,
      registerProject: false,
    })

    // 5. External channel respects its entry ceiling: default read -> no worktree; write -> worktree.
    const channelReadReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Channel read',
      prompt: 'Answer question',
      worktree: true,
      source: {
        kind: 'channel',
        channelKey: 'plugin:tg:default',
        channelTitle: 'Telegram',
      },
    })
    expect(channelReadReq.level).toBe('read')
    expect(channelReadReq.worktree).toBe(false)

    await manager.bindChannel(bot.id, 'plugin:tg:writers', { enabled: true, maxLevel: 'write' })
    const channelWriteReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Channel write',
      prompt: 'Fix typo',
      worktree: false,
      source: {
        kind: 'channel',
        channelKey: 'plugin:tg:writers',
        channelTitle: 'Telegram',
      },
    })
    expect(channelWriteReq.level).toBe('full')
    expect(channelWriteReq.worktree).toBe(true)

    // 6. Remote dispatch sets worktree from permission level regardless of params.worktree.
    await manager.dispatch({
      botId: bot.id,
      targetHostId: 'devbox',
      projectPath: '/srv/api',
      title: 'Remote write',
      prompt: 'Patch endpoint',
      worktree: false,
    })
    await manager.dispatch({
      botId: bot.id,
      targetHostId: 'devbox',
      projectPath: '/srv/readonly',
      title: 'Remote read',
      prompt: 'Check status',
      worktree: true,
    })
    const remoteDispatches = remoteCalls.filter(
      (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
        c.kind === 'dispatch_session',
    )
    expect(remoteDispatches.find((c) => c.title === 'Remote write')?.worktree).toBe(true)
    expect(remoteDispatches.find((c) => c.title === 'Remote read')?.worktree).toBe(false)

    // 7. Offline request whose grant is downgraded to read before retry drops worktree.
    remoteTargets[0]!.online = false
    const heldReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'devbox',
      projectPath: '/srv/api',
      title: 'Downgraded remote',
      prompt: 'Apply patch',
    })
    expect(heldReq.status).toBe('waiting_host')
    expect(heldReq.worktree).toBe(true)

    await manager.update(bot.id, {
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'full' },
        { kind: 'project', hostId: 'devbox', path: '/srv/api', level: 'read' },
      ],
    })
    remoteTargets[0]!.online = true
    const retried = await manager.retryPending(heldReq.id)
    expect(retried.level).toBe('read')
    expect(retried.worktree).toBe(false)
    const downgradedCall = [...remoteCalls]
      .reverse()
      .find(
        (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
          c.kind === 'dispatch_session' && c.title === 'Downgraded remote',
      )
    expect(downgradedCall?.worktree).toBe(false)
  })

  it('decides Bot routine worktree from effective level and records worktree branch in ledger', async () => {
    const sessions = makeFakeSessionBridge()
    const userDataDir = path.join(tmpDir, 'userdata-rt')
    const homeDir = path.join(tmpDir, 'home-rt')
    const extraDir = path.join(homeDir, 'extra-logs')
    await mkdir(userDataDir, { recursive: true })
    await mkdir(extraDir, { recursive: true })
    const manager = new BotManager({
      userDataPath: userDataDir,
      platform: 'darwin',
      homeDir,
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings({ bots: { maxConcurrent: 20, allowAgentHandoff: true } }),
      projects: () => [
        { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 },
        { path: '/Users/dev/docs', name: 'docs', missing: false, lastOpenedAt: 1 },
      ],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
    })
    managers.push(manager)
    await manager.load()

    const bot = await manager.create({
      name: 'Routine Bot',
      handle: 'routinebot',
      agentId: 'claude-code',
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' },
        { kind: 'project', hostId: null, path: '/Users/dev/docs', level: 'read' },
        { kind: 'folder', hostId: null, path: extraDir, level: 'commands' },
      ],
    })

    const makeRoutine = (overrides: {
      id: string
      name: string
      projectPath: string | null
      level: 'read' | 'edit' | 'commands'
    }) =>
      ({
        id: overrides.id,
        name: overrides.name,
        prompt: 'Run task',
        agentId: 'claude-code',
        projectPath: overrides.projectPath,
        options: [],
        scope: { level: overrides.level, web: true },
      }) as unknown as Parameters<BotManager['prepareRoutineRun']>[1]

    // Write-capable project routine -> worktree: true.
    const editProj = await manager.prepareRoutineRun(
      bot.id,
      makeRoutine({ id: 'r1', name: 'Fix lint', projectPath: '/Users/dev/app', level: 'edit' }),
    )
    expect(editProj).toMatchObject({ ok: true, worktree: true, scope: { level: 'edit' } })

    // Read-only routine on write-granted project -> worktree: false.
    const readProj = await manager.prepareRoutineRun(
      bot.id,
      makeRoutine({ id: 'r2', name: 'Audit', projectPath: '/Users/dev/app', level: 'read' }),
    )
    expect(readProj).toMatchObject({ ok: true, worktree: false, scope: { level: 'read' } })

    // Write routine capped by read-only project grant -> worktree: false.
    const cappedProj = await manager.prepareRoutineRun(
      bot.id,
      makeRoutine({
        id: 'r3',
        name: 'Docs edit',
        projectPath: '/Users/dev/docs',
        level: 'commands',
      }),
    )
    expect(cappedProj).toMatchObject({ ok: true, worktree: false, scope: { level: 'read' } })

    // Scratch routine (projectPath: null) -> worktree: false.
    const scratchRoutine = await manager.prepareRoutineRun(
      bot.id,
      makeRoutine({ id: 'r4', name: 'Digest', projectPath: null, level: 'commands' }),
    )
    expect(scratchRoutine).toMatchObject({ ok: true, worktree: false })

    // Extra-folder-only routine -> worktree: false.
    const extraRoutine = await manager.prepareRoutineRun(
      bot.id,
      makeRoutine({ id: 'r5', name: 'Rotate logs', projectPath: extraDir, level: 'commands' }),
    )
    expect(extraRoutine).toMatchObject({ ok: true, worktree: false })

    // recordRoutineRun preserves worktree and branch in the ledger.
    const routine = makeRoutine({
      id: 'r1',
      name: 'Fix lint',
      projectPath: '/Users/dev/app',
      level: 'edit',
    })
    const run = {
      id: 'run-wt-1',
      status: 'running',
      endedAt: null,
    } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['run']
    await manager.recordRoutineRun({
      botId: bot.id,
      routine,
      run,
      sessionId: 'sess-rt-wt',
      projectPath: '/Users/dev/app',
      scope: { level: 'edit', web: true },
      agentId: 'claude-code',
      worktree: true,
      branch: 'kettu/fix-lint',
    })
    const recorded = (await manager.workOf(bot.id)).find((r) => r.sessionId === 'sess-rt-wt')
    expect(recorded).toMatchObject({ worktree: true, branch: 'kettu/fix-lint' })
  })

  it('inherits Bot agent/model/effort, enforces maxDaily/maxConcurrent/timeLimitMinutes guardrails, and runs Bot workspace coordinator mode (#6588)', async () => {
    const sessions = makeFakeSessionBridge()
    const userDataDir = path.join(tmpDir, 'userdata-rt-6588')
    const homeDir = path.join(tmpDir, 'home-rt-6588')
    await mkdir(userDataDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })
    const clock = Date.UTC(2026, 11, 17, 10, 0, 0)
    const manager = new BotManager({
      userDataPath: userDataDir,
      platform: 'darwin',
      homeDir,
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings({ bots: { maxConcurrent: 20, allowAgentHandoff: true } }),
      projects: () => [
        { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 },
        { path: '/Users/dev/ungranted', name: 'ungranted', missing: false, lastOpenedAt: 1 },
      ],
      agents: () => [
        fakeAgent('claude-code', 'Claude Code', true),
        fakeAgent('codex', 'Codex', true),
      ],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
      now: () => clock,
    })
    managers.push(manager)
    await manager.load()

    const bot = await manager.create({
      name: 'Ops Coordinator',
      handle: 'ops-coord',
      agentId: 'claude-code',
      model: 'claude-sonnet-4',
      effort: 'high',
      roleMarkdown: '# Ops Coordinator\nTriage issues and dispatch project fixes.',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: {
        maxDaily: 2,
        maxConcurrent: 1,
        timeLimitMinutes: 30,
        maxUnattendedRounds: null,
      },
    })

    const baseRoutine = {
      id: 'r-001122334455',
      name: 'Hourly triage',
      prompt: 'Check open issues and dispatch fixes.',
      agentId: 'claude-code' as const,
      projectPath: null as string | null,
      botId: bot.id,
      inheritBotAgent: true,
      options: [] as { id: string; value: string | boolean }[],
      trigger: {
        kind: 'schedule' as const,
        schedule: { kind: 'every' as const, minutes: 60, from: clock },
      },
      scope: { level: 'commands' as const, web: true },
      allowSubsessions: true,
      timeLimitMinutes: 120 as const,
      keptRunSessions: 50 as const,
      enabled: true,
      createdAt: clock,
      updatedAt: clock,
      checkedThrough: clock,
    }

    // 1. Dynamic inheritance + Bot workspace mode + stricter Bot time limit (min(120, 30) = 30).
    const first = await manager.prepareRoutineRun(bot.id, baseRoutine)
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error('expected ok')
    expect(first.agentId).toBe('claude-code')
    expect(first.model).toBe('claude-sonnet-4')
    expect(first.effort).toBe('high')
    expect(first.options).toEqual({ model: 'claude-sonnet-4', thought_level: 'high' })
    expect(first.workspace).toBe(true)
    expect(first.worktree).toBe(false)
    expect(first.registerProject).toBe(false)
    expect(first.workspaceDir).toBeTruthy()
    expect(first.timeLimitMinutes).toBe(30)
    expect(first.botTimeLimitMinutes).toBe(30)
    expect(first.prompt).toContain('Workspace mode')

    // 2. Updating the Bot's agent/model/effort flows immediately to inheritBotAgent routines,
    // while explicit routine overrides stay pinned.
    await manager.update(bot.id, {
      agentId: 'codex',
      model: 'gpt-5-codex',
      effort: 'medium',
    })
    const afterUpdate = await manager.prepareRoutineRun(bot.id, baseRoutine)
    expect(afterUpdate.ok).toBe(true)
    if (!afterUpdate.ok) throw new Error('expected ok')
    expect(afterUpdate.agentId).toBe('codex')
    expect(afterUpdate.model).toBe('gpt-5-codex')
    expect(afterUpdate.effort).toBe('medium')
    expect(afterUpdate.options).toEqual({ model: 'gpt-5-codex', thought_level: 'medium' })
    expect(manager.resolveRoutineAgent(bot.id, baseRoutine)).toEqual({
      agentId: 'codex',
      model: 'gpt-5-codex',
    })

    const explicitRoutine = {
      ...baseRoutine,
      id: 'r-aabbccddeeff',
      inheritBotAgent: false,
      agentId: 'claude-code' as const,
      options: [{ id: 'model', value: 'claude-opus-4' }],
      timeLimitMinutes: 15 as const,
    }
    const explicitPrep = await manager.prepareRoutineRun(bot.id, explicitRoutine)
    expect(explicitPrep.ok).toBe(true)
    if (!explicitPrep.ok) throw new Error('expected ok')
    expect(explicitPrep.agentId).toBe('claude-code')
    expect(explicitPrep.model).toBe('claude-opus-4')
    expect(explicitPrep.options).toEqual({ model: 'claude-opus-4' })
    // Routine time limit (15) is stricter than Bot limit (30).
    expect(explicitPrep.timeLimitMinutes).toBe(15)

    // 3. Record workspace routine run -> marks folder work session and occupies concurrency slot.
    const run1 = {
      id: 'run-coord-1',
      routineId: baseRoutine.id,
      status: 'running',
      endedAt: null,
    } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['run']
    await manager.recordRoutineRun({
      botId: bot.id,
      routine: baseRoutine,
      run: run1,
      sessionId: 'sess-coord-1',
      projectPath: afterUpdate.workspaceDir!,
      scope: afterUpdate.scope,
      agentId: afterUpdate.agentId,
      model: afterUpdate.model,
      effort: afterUpdate.effort,
      workspace: true,
      worktree: false,
      bot: afterUpdate.bot,
    })
    expect(manager.isFolderWorkSession('sess-coord-1')).toBe(true)

    // 4. Concurrency guardrail (maxConcurrent: 1) skips overlapping Bot routine run with clear reason.
    const blockedConcurrent = await manager.prepareRoutineRun(bot.id, baseRoutine)
    expect(blockedConcurrent).toMatchObject({
      ok: false,
      skipReason: 'bot_limit',
      wait: 'bot_slots',
    })
    expect(await manager.routineLimit(bot.id)).toBe('bot_slots')
    if (blockedConcurrent.ok) throw new Error('expected skipped')
    expect(blockedConcurrent.reason).toContain('concurrent session limit (1)')

    // 5. Coordinator routine in Bot workspace can dispatch authorized project work (with worktree),
    // while unauthorized projects remain blocked.
    await manager.update(bot.id, {
      limits: {
        maxDaily: 2,
        maxConcurrent: 2,
        timeLimitMinutes: 30,
        maxUnattendedRounds: null,
      },
    })
    const dispatched = await manager.dispatch({
      botId: bot.id,
      parentSessionId: 'sess-coord-1',
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fix issue #10',
      prompt: 'Fix the regression and run tests',
    })
    expect(dispatched.worktree).toBe(true)
    expect(dispatched.parentRequestId).toBe(afterUpdate.bot.requestId)
    expect(dispatched.source.kind).toBe('routine')

    await expect(
      manager.dispatch({
        botId: bot.id,
        parentSessionId: 'sess-coord-1',
        targetHostId: null,
        projectPath: '/Users/dev/ungranted',
        title: 'Unauthorized',
        prompt: 'Should fail',
      }),
    ).rejects.toThrow(/grant|authorized/i)

    // 6. Completing parent routine updates ONLY the parent routine request (not its child dispatch).
    await manager.notifyRoutineRunEnded(bot.id, baseRoutine, {
      ...run1,
      status: 'succeeded',
      endedAt: clock + 5_000,
      output: 'Dispatched 1 fix',
    } as Parameters<BotManager['notifyRoutineRunEnded']>[2])
    const work = await manager.workOf(bot.id)
    expect(work.find((r) => r.id === afterUpdate.bot.requestId)?.status).toBe('delivered')
    expect(work.find((r) => r.id === dispatched.id)?.status).toBe('running')

    // 7. Daily guardrail (maxDaily: 2, now reached by parent routine + child dispatch) skips next run.
    const blockedDaily = await manager.prepareRoutineRun(bot.id, baseRoutine)
    expect(blockedDaily).toMatchObject({
      ok: false,
      skipReason: 'bot_limit',
      wait: 'bot_daily',
    })
    expect(await manager.routineLimit(bot.id)).toBe('bot_daily')
    if (blockedDaily.ok) throw new Error('expected daily limit skip')
    expect(blockedDaily.reason).toContain('daily dispatch limit (2)')
  })

  it('caps Bot routine permissionMode against target grants and allows full-access on Bot workspace or full-grant targets (#6948)', async () => {
    const sessions = makeFakeSessionBridge()
    const userDataDir = path.join(tmpDir, 'userdata-rt-6948')
    const homeDir = path.join(tmpDir, 'home-rt-6948')
    const fullFolder = path.join(tmpDir, 'extra-full-6948')
    await mkdir(userDataDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })
    await mkdir(fullFolder, { recursive: true })
    const clock = Date.UTC(2026, 11, 21, 9, 0, 0)
    const manager = new BotManager({
      userDataPath: userDataDir,
      platform: 'darwin',
      homeDir,
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings({ bots: { maxConcurrent: 20, allowAgentHandoff: true } }),
      projects: () => [
        { path: '/Users/dev/full-proj', name: 'full-proj', missing: false, lastOpenedAt: 1 },
        { path: '/Users/dev/cmd-proj', name: 'cmd-proj', missing: false, lastOpenedAt: 1 },
        { path: '/Users/dev/write-proj', name: 'write-proj', missing: false, lastOpenedAt: 1 },
        { path: '/Users/dev/read-proj', name: 'read-proj', missing: false, lastOpenedAt: 1 },
      ],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
      now: () => clock,
    })
    managers.push(manager)
    await manager.load()

    const bot = await manager.create({
      name: 'Release Bot',
      handle: 'release-bot',
      agentId: 'claude-code',
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/full-proj', level: 'full' },
        { kind: 'project', hostId: null, path: '/Users/dev/cmd-proj', level: 'commands' },
        { kind: 'project', hostId: null, path: '/Users/dev/write-proj', level: 'write' },
        { kind: 'project', hostId: null, path: '/Users/dev/read-proj', level: 'read' },
        { kind: 'folder', hostId: null, path: fullFolder, level: 'full' },
      ],
    })

    const makeRoutine = (overrides: {
      id: string
      projectPath: string | null
      scopeLevel?: 'read' | 'edit' | 'commands'
      permissionMode?: 'ask' | 'accept-edits' | 'auto' | 'full-access' | null
    }) =>
      ({
        id: overrides.id,
        name: `Routine ${overrides.id}`,
        prompt: 'Run scheduled work',
        agentId: 'claude-code' as const,
        projectPath: overrides.projectPath,
        botId: bot.id,
        options: [],
        scope: { level: overrides.scopeLevel ?? 'commands', web: false },
        ...(overrides.permissionMode !== undefined
          ? { permissionMode: overrides.permissionMode }
          : {}),
        timeLimitMinutes: 60 as const,
        keptRunSessions: 50 as const,
      }) as unknown as Parameters<BotManager['prepareRoutineRun']>[1]

    // 1. Bot workspace (projectPath: null) allows full-access without a project worktree.
    expect(await manager.routineGrantLevel(bot.id, null)).toBe('full')
    const workspaceFull = await manager.prepareRoutineRun(
      bot.id,
      makeRoutine({
        id: 'r-ws',
        projectPath: null,
        scopeLevel: 'read',
        permissionMode: 'full-access',
      }),
    )
    expect(workspaceFull).toMatchObject({
      ok: true,
      permissionMode: 'full-access',
      level: 'full',
      workspace: true,
      worktree: false,
    })

    // 2. Full-grant project allows full-access and allocates an isolated worktree even if scope is read.
    expect(await manager.routineGrantLevel(bot.id, '/Users/dev/full-proj')).toBe('full')
    const fullProj = await manager.prepareRoutineRun(
      bot.id,
      makeRoutine({
        id: 'r-full',
        projectPath: '/Users/dev/full-proj',
        scopeLevel: 'read',
        permissionMode: 'full-access',
      }),
    )
    expect(fullProj).toMatchObject({
      ok: true,
      permissionMode: 'full-access',
      level: 'full',
      worktree: true,
    })

    // 3. Full-grant extra folder allows full-access without allocating a git worktree.
    expect(await manager.routineGrantLevel(bot.id, fullFolder)).toBe('full')
    const fullExtra = await manager.prepareRoutineRun(
      bot.id,
      makeRoutine({ id: 'r-folder', projectPath: fullFolder, permissionMode: 'full-access' }),
    )
    expect(fullExtra).toMatchObject({
      ok: true,
      permissionMode: 'full-access',
      level: 'full',
      worktree: false,
    })

    // 4. Project grants clamp full-access to their ceiling; write and commands from before are full.
    const cmdCapped = await manager.prepareRoutineRun(
      bot.id,
      makeRoutine({
        id: 'r-cmd',
        projectPath: '/Users/dev/cmd-proj',
        permissionMode: 'full-access',
      }),
    )
    expect(cmdCapped).toMatchObject({
      ok: true,
      permissionMode: 'full-access',
      level: 'full',
      worktree: true,
    })

    const writeCapped = await manager.prepareRoutineRun(
      bot.id,
      makeRoutine({
        id: 'r-write',
        projectPath: '/Users/dev/write-proj',
        permissionMode: 'full-access',
      }),
    )
    expect(writeCapped).toMatchObject({
      ok: true,
      permissionMode: 'full-access',
      level: 'full',
      worktree: true,
    })

    const readCapped = await manager.prepareRoutineRun(
      bot.id,
      makeRoutine({
        id: 'r-read',
        projectPath: '/Users/dev/read-proj',
        permissionMode: 'full-access',
      }),
    )
    expect(readCapped).toMatchObject({
      ok: true,
      permissionMode: 'ask',
      level: 'read',
      worktree: false,
    })

    // 5. Scope-gated routine (permissionMode omitted) stays null and keeps scope ceiling.
    const scopedOnly = await manager.prepareRoutineRun(
      bot.id,
      makeRoutine({ id: 'r-scoped', projectPath: '/Users/dev/full-proj', scopeLevel: 'edit' }),
    )
    expect(scopedOnly).toMatchObject({
      ok: true,
      permissionMode: null,
      level: 'write',
      scope: { level: 'edit', web: false },
      worktree: true,
    })

    // 6. Ungranted project fails closed with null grant level and skipped run.
    expect(await manager.routineGrantLevel(bot.id, '/Users/dev/ungranted')).toBeNull()
    const ungranted = await manager.prepareRoutineRun(
      bot.id,
      makeRoutine({
        id: 'r-none',
        projectPath: '/Users/dev/ungranted',
        permissionMode: 'full-access',
      }),
    )
    expect(ungranted).toMatchObject({ ok: false, skipReason: 'bot_unavailable' })

    // 7. recordRoutineRun preserves explicit full level in the Bot ledger.
    const run = {
      id: 'run-full-6948',
      status: 'running',
      endedAt: null,
    } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['run']
    await manager.recordRoutineRun({
      botId: bot.id,
      routine: makeRoutine({
        id: 'r-full',
        projectPath: '/Users/dev/full-proj',
        permissionMode: 'full-access',
      }),
      run,
      sessionId: 'sess-full-6948',
      projectPath: '/Users/dev/full-proj',
      scope: { level: 'commands', web: false },
      level: 'full',
      agentId: 'claude-code',
      worktree: true,
    })
    expect(
      (await manager.workOf(bot.id)).find((r) => r.sessionId === 'sess-full-6948')?.level,
    ).toBe('full')
  })
})

describe('Peer Bot-to-Bot handoff, provenance and 30-day idle dismissal (#3905)', () => {
  let tmpDir: string
  let sessions: ReturnType<typeof makeFakeSessionBridge>
  let settings: HostSettings
  let events: HostEvent[]
  let manager: BotManager
  let clock: number

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-3905-'))
    sessions = makeFakeSessionBridge()
    settings = makeHostSettings({ bots: { maxConcurrent: 4, allowAgentHandoff: true } })
    events = []
    clock = Date.UTC(2026, 11, 3, 12, 0, 0)
    const projects: Project[] = [
      { path: '/Users/dev/KettuAI', name: 'KettuAI', missing: false, lastOpenedAt: 1000 },
      { path: '/Users/dev/website', name: 'website', missing: false, lastOpenedAt: 1000 },
    ]
    const agents: AgentStatus[] = [fakeAgent('claude-code', 'Claude Code', true)]
    manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => agents,
      sessions: sessions.bridge,
      emit: (event) => events.push(event),
      log: () => {},
      now: () => clock,
      reportDebounceMs: 10,
    })
    await manager.load()
  })

  afterEach(async () => {
    await manager?.dispose()
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
  })

  it('hands off peer-to-peer from Bot main chat with fromBot=true, refuses handing back, and reports back', async () => {
    const dev = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/KettuAI', level: 'commands' }],
    })
    const docs = await manager.create({
      name: 'Docs',
      handle: 'docs',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/website', level: 'write' }],
    })
    const qa = await manager.create({
      name: 'QA',
      handle: 'qa',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/KettuAI', level: 'read' }],
    })

    const devMain = await manager.ensureMainSession(dev.id)

    // Self-handoff is refused.
    await expect(
      manager.handoff({ botId: dev.id, sessionId: devMain, text: 'Loop to self' }),
    ).rejects.toThrow('cannot hand off work to itself')

    // Peer handoff Dev -> Docs records fromBot=true on Dev's main thread and runs as Docs's own job.
    const handoff = await manager.handoff({
      botId: docs.id,
      sessionId: devMain,
      text: 'Update the relay pairing docs after the port change',
    })
    expect(sessions.handoffs.find((h) => h.entryId === handoff.entryId)).toMatchObject({
      sessionId: devMain,
      fromBot: true,
      status: 'sent',
    })
    const jobSessionId = handoff.botSessionId!
    expect(jobSessionId).toMatch(/^work-/)
    expect(manager.isHandoffMainTurn(jobSessionId)).toBe(false)

    // Handing it back to Dev, already on the chain, is refused.
    await expect(
      manager.handoff({ botId: dev.id, sessionId: jobSessionId, text: 'Back to Dev' }),
    ).rejects.toThrow("Dev is already on this job's chain (Dev → Docs)")
    expect(qa.id).toBeTruthy()

    // Work the job starts in a project inherits Docs's own grant (write, not clamped to Ask) and
    // the job's chain, so it cannot go back to Dev either.
    const req = await manager.dispatch({
      botId: docs.id,
      targetHostId: null,
      projectPath: '/Users/dev/website',
      title: 'Update pairing docs',
      prompt: 'Update pairing docs for the new port',
      parentSessionId: jobSessionId,
    })
    expect(req.handedOff).toBe(true)
    expect(req.handoffChain).toEqual([dev.id, docs.id])
    expect(req.level).toBe('commands')
    await expect(
      manager.handoff({ botId: dev.id, sessionId: req.sessionId!, text: 'Back from work' }),
    ).rejects.toThrow("Dev is already on this job's chain")

    // The project work ends -> it reports to the job -> the job ends -> Dev main gets the report.
    sessions.repliesBySession.set(req.sessionId!, 'Updated docs/relay-pairing.md.')
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect(sessions.reports.some((r) => r.sessionId === jobSessionId)).toBe(true)
    expect(sessions.handoffs.find((h) => h.entryId === handoff.entryId)?.status).toBe('sent')

    sessions.repliesBySession.set(jobSessionId, 'Updated the relay pairing guide.')
    await manager.onLocalSessionUpdate({
      sessionId: jobSessionId,
      status: 'running',
      permissionCount: 0,
    })
    await manager.onLocalSessionUpdate({
      sessionId: jobSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    expect(sessions.handoffs.find((h) => h.entryId === handoff.entryId)).toMatchObject({
      status: 'completed',
      summary: 'Updated the relay pairing guide.',
    })
    expect(
      sessions.reports.some(
        (r) => r.sessionId === devMain && r.text.includes('Updated the relay pairing guide.'),
      ),
    ).toBe(true)
    // Docs's main chat never took the job.
    const docsMain = (await manager.get(docs.id)).mainSessionId
    expect(sessions.sent.filter((m) => docsMain !== null && m.sessionId === docsMain)).toEqual([])
  })

  it('persists createdBy provenance and idleDismissedAt across restart and clears dismissal on new work', async () => {
    const dev = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/KettuAI', level: 'commands' }],
    })
    const docs = await manager.create({
      name: 'Docs',
      handle: 'docs',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/website', level: 'write' }],
      createdBy: {
        kind: 'bot',
        at: clock,
        botId: dev.id,
        botName: dev.name,
        request: 'Make a Bot for docs updates',
      },
    })
    expect(docs.createdBy).toEqual({
      kind: 'bot',
      at: clock,
      botId: dev.id,
      botName: 'Dev',
      request: 'Make a Bot for docs updates',
    })

    clock += 31 * 24 * 60 * 60 * 1000
    await manager.dismissIdle([docs.id])
    expect((await manager.get(docs.id)).idleDismissedAt).toBe(clock)

    // Reload manager from disk and confirm createdBy and idleDismissedAt survived.
    await manager.dispose()
    const projects: Project[] = [
      { path: '/Users/dev/KettuAI', name: 'KettuAI', missing: false, lastOpenedAt: 1000 },
      { path: '/Users/dev/website', name: 'website', missing: false, lastOpenedAt: 1000 },
    ]
    const agents: AgentStatus[] = [fakeAgent('claude-code', 'Claude Code', true)]
    manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => agents,
      sessions: sessions.bridge,
      emit: (event) => events.push(event),
      log: () => {},
      now: () => clock,
      reportDebounceMs: 10,
    })
    await manager.load()

    const reloaded = await manager.get(docs.id)
    expect(reloaded.createdBy).toEqual({
      kind: 'bot',
      at: Date.UTC(2026, 11, 3, 12, 0, 0),
      botId: dev.id,
      botName: 'Dev',
      request: 'Make a Bot for docs updates',
    })
    expect(reloaded.idleDismissedAt).toBe(clock)

    // New work records lastWorkAt and clears idleDismissedAt so a future 30-day idle period flags again.
    clock += 60_000
    await manager.dispatch({
      botId: docs.id,
      targetHostId: null,
      projectPath: '/Users/dev/website',
      title: 'Refresh README',
      prompt: 'Refresh README',
    })
    const worked = await manager.get(docs.id)
    expect(worked.lastWorkAt).toBe(clock)
    expect(worked.idleDismissedAt).toBeUndefined()
  })
})

describe('Stopped child work terminal state and late report suppression (#3953)', () => {
  let tmpDir: string
  let events: HostEvent[]
  let sessions: ReturnType<typeof makeFakeSessionBridge>
  let manager: BotManager
  let settings: HostSettings
  let clock: number
  let remoteTargets: BotHostTarget[]

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-stop-report-'))
    events = []
    sessions = makeFakeSessionBridge()
    clock = Date.UTC(2026, 11, 4, 6, 0, 0)
    const baseSettings = makeHostSettings()
    settings = {
      ...baseSettings,
      bots: { allowAgentHandoff: true, ...baseSettings.bots, maxConcurrent: 4 },
    }
    remoteTargets = [
      {
        hostId: 'host-linux',
        name: 'Linux Build Box',
        platform: 'linux',
        online: true,
        self: false,
        projects: [{ path: '/srv/api', name: 'api' }],
        agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
        load: null,
      },
    ]
    const localProjects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ]
    manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => localProjects,
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      remote: async (call) => {
        if (call.kind === 'list_targets') return { ok: true, data: remoteTargets }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: 'remote-work-1', branch: 'main' } }
        }
        if (call.kind === 'read_session_reply') {
          return { ok: true, data: 'Next I will verify remote logs...' }
        }
        return { ok: true, data: null }
      },
      emit: (event) => events.push(event),
      log: () => {},
      now: () => clock,
      reportDebounceMs: 150,
    })
    await manager.load()
  })

  afterEach(async () => {
    await manager.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  async function makeBot() {
    return manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' },
        { kind: 'project', hostId: 'host-linux', path: '/srv/api', level: 'read' },
      ],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
    })
  }

  it('marks a Bot work session cancelled on stop_session and never emits a partial completed report', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Investigate the issue' })
    const mainSessionId = (await manager.get(bot.id)).mainSessionId!

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Read-only audit',
      prompt: 'Inspect logs',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    expect(req.status).toBe('running')
    // Simulate mid-turn intermediate progress text left in the stopped child session.
    sessions.repliesBySession.set(req.sessionId!, 'Next I will verify the remaining files...')

    // Parent Bot main stops the read-only child after answering from existing evidence.
    const stopId = manager.beginSessionStop({
      callerSessionId: mainSessionId,
      targetHostId: null,
      sessionId: req.sessionId!,
      cascade: true,
    })
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'cancelled',
    })
    await manager.finishSessionStop({
      stopId,
      callerSessionId: mainSessionId,
      targetHostId: null,
      sessionIds: [req.sessionId!],
      cascade: true,
    })

    // Even a late passive session update arriving afterward cannot reopen or report the stopped work.
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock + 50,
      lastTurnReason: 'end_turn',
    })
    await new Promise((resolve) => setTimeout(resolve, 200))

    const updated = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
    expect(updated.status).toBe('cancelled')
    expect(updated.summary).toBeNull()
    expect(updated.error).toBeNull()
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(0)
    expect(sessions.dispatches.at(-1)).toMatchObject({
      requestId: req.id,
      status: 'cancelled',
    })
  })

  it('cancels a pending debounced report when stop_session races after turn end while preserving sibling reports', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Run two checks' })
    const mainSessionId = (await manager.get(bot.id)).mainSessionId!

    const stoppedReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Check A (stopped in debounce window)',
      prompt: 'Check A',
    })
    const keptReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Check B (completed)',
      prompt: 'Check B',
    })
    sessions.repliesBySession.set(stoppedReq.sessionId!, 'Partial progress on A...')
    sessions.repliesBySession.set(keptReq.sessionId!, 'Final result for B.')

    // Both finish and enter the debounce window before flushMainReports fires.
    await Promise.all([
      manager.onLocalSessionUpdate({
        sessionId: stoppedReq.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: clock,
        lastTurnReason: 'end_turn',
      }),
      manager.onLocalSessionUpdate({
        sessionId: keptReq.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: clock,
        lastTurnReason: 'end_turn',
      }),
    ])

    // Parent stops Check A inside the debounce window.
    const stopId = manager.beginSessionStop({
      callerSessionId: mainSessionId,
      targetHostId: null,
      sessionId: stoppedReq.sessionId!,
      cascade: true,
    })
    await manager.finishSessionStop({
      stopId,
      callerSessionId: mainSessionId,
      targetHostId: null,
      sessionIds: [stoppedReq.sessionId!],
      cascade: true,
    })

    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(1)
      },
      { timeout: 10_000 },
    )
    await new Promise((resolve) => setTimeout(resolve, 200))

    const reports = sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report'))
    expect(reports).toHaveLength(1)
    expect(reports[0]!.text).toContain(keptReq.id)
    expect(reports[0]!.text).not.toContain(stoppedReq.id)
    expect(reports[0]!.text).not.toContain('Partial progress on A')

    const ledger = await manager.workOf(bot.id)
    expect(ledger.find((r) => r.id === stoppedReq.id)?.status).toBe('cancelled')
    expect(ledger.find((r) => r.id === stoppedReq.id)?.summary).toBeNull()
    expect(ledger.find((r) => r.id === keptReq.id)?.status).toBe('delivered')
  })

  it('suppresses report delivery when stop_session races with an in-flight readWorkReply', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Investigate' })
    const mainSessionId = (await manager.get(bot.id)).mainSessionId!

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'In-flight reply race',
      prompt: 'Check status',
    })

    let resolveReply!: (value: string | null) => void
    vi.mocked(sessions.bridge.readLatestReply).mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveReply = resolve
        }),
    )

    // Session transitions to ready and yields inside readWorkReply.
    const updatePromise = manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    await Promise.resolve()

    // While readWorkReply is in flight, parent calls stop_session.
    const stopId = manager.beginSessionStop({
      callerSessionId: mainSessionId,
      targetHostId: null,
      sessionId: req.sessionId!,
      cascade: true,
    })
    // Reply resolves mid-stop before finishSessionStop runs.
    resolveReply('Next I will check module X...')
    await updatePromise

    await manager.finishSessionStop({
      stopId,
      callerSessionId: mainSessionId,
      targetHostId: null,
      sessionIds: [req.sessionId!],
      cascade: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 200))

    const updated = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
    expect(updated.status).toBe('cancelled')
    expect(updated.summary).toBeNull()
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(0)
  })

  it('drops already-queued main-session reports via dropPendingReports when stop_session arrives after debounce', async () => {
    const dropSpy = vi.fn(() => 1)
    sessions.bridge.dropPendingReports = dropSpy

    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Investigate' })
    const mainSessionId = (await manager.get(bot.id)).mainSessionId!
    sessions.runningSessions.add(mainSessionId)

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Already-queued report race',
      prompt: 'Check files',
    })

    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(1)
      },
      { timeout: 10_000 },
    )

    const stopId = manager.beginSessionStop({
      callerSessionId: mainSessionId,
      targetHostId: null,
      sessionId: req.sessionId!,
      cascade: true,
    })
    await manager.finishSessionStop({
      stopId,
      callerSessionId: mainSessionId,
      targetHostId: null,
      sessionIds: [req.sessionId!],
      cascade: true,
    })

    expect(dropSpy).toHaveBeenCalledWith(mainSessionId, [req.sessionId!], null)
    const updated = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
    expect(updated.status).toBe('cancelled')
    expect(updated.summary).toBeNull()
  })

  it('marks work cancelled without reporting when a local or remote session ends with lastTurnReason cancelled', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Run work' })

    const localReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Local user-stopped work',
      prompt: 'Inspect',
    })
    sessions.repliesBySession.set(localReq.sessionId!, 'Mid-turn progress text...')
    await manager.onLocalSessionUpdate({
      sessionId: localReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'cancelled',
    })

    const remoteReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/api',
      title: 'Remote user-stopped work',
      prompt: 'Inspect remote',
    })
    expect(remoteReq.status).toBe('running')
    expect(remoteReq.sessionId).toBe('remote-work-1')
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-linux',
      sessionId: remoteReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'cancelled',
    })
    await new Promise((resolve) => setTimeout(resolve, 200))

    const ledger = await manager.workOf(bot.id)
    expect(ledger.find((r) => r.id === localReq.id)).toMatchObject({
      status: 'cancelled',
      summary: null,
    })
    expect(ledger.find((r) => r.id === remoteReq.id)).toMatchObject({
      status: 'cancelled',
      summary: null,
    })
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(0)
  })

  it('never marks cancelled work delivered when cancelRequest triggers synchronous session ready updates', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Start work' })
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Sync teardown race',
      prompt: 'Check',
    })
    sessions.repliesBySession.set(req.sessionId!, 'Partial step 1...')

    // Simulate stopSession emitting a ready summary without lastTurnReason mid-teardown.
    vi.mocked(sessions.bridge.stopSession!).mockImplementationOnce(async (sessionId) => {
      sessions.stopped.push(sessionId)
      await manager.onLocalSessionUpdate({
        sessionId,
        status: 'ready',
        permissionCount: 0,
      })
    })

    const cancelled = await manager.cancelRequest(req.id)
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.summary).toBeNull()
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(0)
  })

  it('suppresses folder-work child report when the parent folder session stops it and marks external cancel non-actionable', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Triage' })

    const folder = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      title: 'Folder triage',
      prompt: 'Investigate',
      workspace: true,
    })
    const selfStoppedChild = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Read-only child',
      prompt: 'Check logs',
      parentSessionId: folder.sessionId!,
    })
    sessions.repliesBySession.set(selfStoppedChild.sessionId!, 'Next I will verify...')

    // Folder work itself calls stop_session on its child: no report should wake the folder session.
    const stopId = manager.beginSessionStop({
      callerSessionId: folder.sessionId!,
      targetHostId: null,
      sessionId: selfStoppedChild.sessionId!,
      cascade: true,
    })
    await manager.onLocalSessionUpdate({
      sessionId: selfStoppedChild.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'cancelled',
    })
    await manager.finishSessionStop({
      stopId,
      callerSessionId: folder.sessionId!,
      targetHostId: null,
      sessionIds: [selfStoppedChild.sessionId!],
      cascade: true,
    })

    expect(sessions.reports).toHaveLength(0)
    expect((await manager.workOf(bot.id)).find((r) => r.id === selfStoppedChild.id)?.status).toBe(
      'cancelled',
    )

    // External cancellation while folder work is waiting delivers a clearly-marked stopped report without partial summary.
    const externallyStoppedChild = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Externally cancelled child',
      prompt: 'Check more logs',
      parentSessionId: folder.sessionId!,
    })
    sessions.repliesBySession.set(externallyStoppedChild.sessionId!, 'Incomplete partial note...')
    await manager.cancelRequest(externallyStoppedChild.id)

    expect(sessions.reports).toHaveLength(1)
    expect(sessions.reports[0]!.sessionId).toBe(folder.sessionId)
    expect(sessions.reports[0]!.from.ended?.stopReason).toBe('cancelled')
    expect(sessions.reports[0]!.text).toContain('[Bot work report — 1 item stopped]')
    expect(sessions.reports[0]!.text).toContain('cancelled (stopped')
    expect(sessions.reports[0]!.text).not.toContain('Incomplete partial note')
    expect(sessions.reports[0]!.text).not.toContain('(completed)')
  })

  it('blocks racing remote session_update during stop_session and re-arms deferred reports on cancelSessionStop', async () => {
    const bot = await makeBot()
    await manager.sendMain({ botId: bot.id, text: 'Check remote' })
    const mainSessionId = (await manager.get(bot.id)).mainSessionId!

    const remoteReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/api',
      title: 'Remote read-only check',
      prompt: 'Inspect remote logs',
    })
    expect(remoteReq.status).toBe('running')
    expect(remoteReq.sessionId).toBe('remote-work-1')

    // Remote stop begins; a racing `end_turn` remote event arrives while stop RPC is in flight.
    const stopId = manager.beginSessionStop({
      callerSessionId: mainSessionId,
      targetHostId: 'host-linux',
      sessionId: remoteReq.sessionId!,
      cascade: true,
    })
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-linux',
      sessionId: remoteReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    await manager.finishSessionStop({
      stopId,
      callerSessionId: mainSessionId,
      targetHostId: 'host-linux',
      sessionIds: [remoteReq.sessionId!],
      cascade: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 200))

    const updated = (await manager.workOf(bot.id)).find((r) => r.id === remoteReq.id)!
    expect(updated.status).toBe('cancelled')
    expect(updated.summary).toBeNull()
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(0)

    // Contrast: if a stop guard is rolled back via cancelSessionStop, a deferred pending report flushes.
    const localReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Rollback test',
      prompt: 'Run check',
    })
    await manager.onLocalSessionUpdate({
      sessionId: localReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    const rollbackStopId = manager.beginSessionStop({
      callerSessionId: mainSessionId,
      targetHostId: null,
      sessionId: localReq.sessionId!,
      cascade: true,
    })
    // Wait past debounce while guard holds the report deferred, then roll back.
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(
      sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
    ).toHaveLength(0)

    manager.cancelSessionStop(rollbackStopId)
    await vi.waitFor(
      () => {
        expect(
          sessions.sent.filter((s) => s.kettu && s.text.includes('[Bot work report')),
        ).toHaveLength(1)
      },
      { timeout: 10_000 },
    )
  })
})

describe('Bots hand work along a chain started by the user, and private Bots (#4061, #4062)', () => {
  let tmpDir: string
  let sessions: ReturnType<typeof makeFakeSessionBridge>
  let settings: HostSettings
  let manager: BotManager
  let clock: number

  function makeManager(): BotManager {
    return new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => [
        { path: '/Users/dev/KettuAI', name: 'KettuAI', missing: false, lastOpenedAt: 1000 },
      ],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
      now: () => clock,
      reportDebounceMs: 10,
    })
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-4061-'))
    sessions = makeFakeSessionBridge()
    settings = makeHostSettings({ bots: { maxConcurrent: 6, allowAgentHandoff: true } })
    clock = Date.UTC(2026, 11, 4, 9, 0, 0)
    manager = makeManager()
    await manager.load()
  })

  afterEach(async () => {
    await manager?.dispose()
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
  })

  const grant = [{ kind: 'computer' as const, hostId: null, level: 'commands' as const }]
  const make = (name: string, handle: string) =>
    manager.create({ name, handle, agentId: 'claude-code', grants: grant })

  async function endTurn(sessionId: string, reply: string) {
    sessions.repliesBySession.set(sessionId, reply)
    await manager.onLocalSessionUpdate({ sessionId, status: 'ready', permissionCount: 0 })
  }

  /** The prompt a hand-off's own session started with. */
  async function jobPrompt(sessionId: string): Promise<string> {
    const mock = vi.mocked(sessions.bridge.createWorkSession)
    for (let i = 0; i < mock.mock.calls.length; i++) {
      const created = await mock.mock.results[i]!.value
      if (created.sessionId === sessionId) {
        const { prompt } = mock.mock.calls[i]![0]
        if (typeof prompt !== 'string') throw new Error('Expected a text-only handoff')
        return prompt
      }
    }
    return ''
  }

  it('passes the user’s work on along a chain, never back to a Bot already on it', async () => {
    const chief = await make('Chief', 'chief')
    const x = await make('X Ops', 'x-ops')
    const dev = await make('Dev', 'dev')
    const chiefMain = await manager.ensureMainSession(chief.id)

    const first = await manager.handoff({
      botId: x.id,
      sessionId: chiefMain,
      text: 'Write this week’s report on the account.\nUse last week’s as the model.',
      title: 'Write the weekly report',
    })
    expect(manager.handoffTrailOf(first.botSessionId!)).toEqual({
      origin: 'owner',
      chain: [chief.id, x.id],
      botId: x.id,
    })
    const forwarded = await jobPrompt(first.botSessionId!)
    expect(forwarded).toContain('[Handed to you by Bot "Chief" (@chief)')
    expect(forwarded).toContain('job: Write the weekly report]')
    expect(forwarded).toContain(
      "Bots already on this job's chain, which cannot be handed it again: Chief.",
    )

    // X Ops passes part of it on to Dev.
    const second = await manager.handoff({
      botId: dev.id,
      sessionId: first.botSessionId!,
      text: 'Check the follower numbers',
    })
    expect(manager.handoffTrailOf(second.botSessionId!).chain).toEqual([chief.id, x.id, dev.id])
    expect(await jobPrompt(second.botSessionId!)).toContain(
      "Bots already on this job's chain, which cannot be handed it again: Chief, X Ops.",
    )

    // Neither Chief nor X Ops can be handed it back.
    await expect(
      manager.handoff({ botId: chief.id, sessionId: second.botSessionId!, text: 'Back to you' }),
    ).rejects.toThrow(
      "Chief is already on this job's chain (Chief → X Ops → Dev), so it cannot be handed back " +
        'to it. Finish it here, or hand it to a Bot not on the chain.',
    )
    await expect(
      manager.handoff({ botId: x.id, sessionId: second.botSessionId!, text: 'Back to you' }),
    ).rejects.toThrow("X Ops is already on this job's chain")

    // Work Dev starts for it keeps the chain.
    const work = await manager.dispatch({
      botId: dev.id,
      targetHostId: null,
      projectPath: '/Users/dev/KettuAI',
      title: 'Count followers',
      prompt: 'Count followers',
      parentSessionId: second.botSessionId!,
    })
    expect(work.handoffChain).toEqual([chief.id, x.id, dev.id])
    await expect(
      manager.handoff({ botId: chief.id, sessionId: work.sessionId!, text: 'Back to Chief' }),
    ).rejects.toThrow("Chief is already on this job's chain")

    // Both jobs show in Chief's view, which started the chain, and the second in Dev's.
    const chiefView = await manager.get(chief.id)
    expect(chiefView.handoffs?.map((h) => [h.fromBotId, h.toBotId, h.status, h.title])).toEqual(
      expect.arrayContaining([
        [chief.id, x.id, 'running', 'Write the weekly report'],
        [x.id, dev.id, 'running', 'Check the follower numbers'],
      ]),
    )
    expect((await manager.get(dev.id)).handoffs?.map((h) => h.toBotId)).toEqual([dev.id])

    // A fresh turn the user starts in a chat begins a new chain.
    expect(manager.handoffTrailOf(chiefMain)).toEqual({
      origin: 'owner',
      chain: [chief.id],
      botId: chief.id,
    })
  })

  it('never hands on outside work, and lets the user’s own Routine pass its work on', async () => {
    const dev = await make('Dev', 'dev')
    const ops = await make('Ops', 'ops')
    const fromComment = await manager.dispatch({
      botId: dev.id,
      targetHostId: null,
      projectPath: '/Users/dev/KettuAI',
      title: 'Answer the review comment',
      prompt: 'Answer the review comment',
      source: { kind: 'channel', channelKey: 'plugin:p1:github', chatId: 'KettuAI/Kettu' },
    })
    expect(manager.handoffTrailOf(fromComment.sessionId!).origin).toBe('outside')
    await expect(
      manager.handoff({ botId: ops.id, sessionId: fromComment.sessionId!, text: 'Take this' }),
    ).rejects.toThrow('This work came from outside')

    const fromRoutine = await manager.dispatch({
      botId: dev.id,
      targetHostId: null,
      projectPath: '/Users/dev/KettuAI',
      title: 'Nightly build',
      prompt: 'Run the nightly build',
      source: { kind: 'routine', routineId: 'rt-1', runId: 'run-1' },
    })
    expect(manager.handoffTrailOf(fromRoutine.sessionId!)).toEqual({
      origin: 'routine',
      chain: [dev.id],
      botId: dev.id,
    })
    const passed = await manager.handoff({
      botId: ops.id,
      sessionId: fromRoutine.sessionId!,
      text: 'Deploy the nightly build',
    })
    expect(manager.handoffTrailOf(passed.botSessionId!)).toEqual({
      origin: 'routine',
      chain: [dev.id, ops.id],
      botId: ops.id,
    })
  })

  it('refuses work from other Bots when the Bot turns it off, but not the user’s own sessions', async () => {
    const chief = await make('Chief', 'chief')
    const dev = await make('Dev', 'dev')
    await manager.update(dev.id, { collab: { acceptHandoffs: false } })
    const chiefMain = await manager.ensureMainSession(chief.id)
    await expect(
      manager.handoff({ botId: dev.id, sessionId: chiefMain, text: 'Fix the build' }),
    ).rejects.toThrow(
      'Dev does not take work from other Bots; the user turned that off in its settings. Do it ' +
        'here, or tell the user.',
    )
    await expect(
      manager.handoff({ botId: dev.id, sessionId: 'user-sess-1', text: 'Fix the build' }),
    ).resolves.toMatchObject({ entryId: expect.any(String) })
  })

  it('hides a private Bot from all but its exceptions, and only when the user asked in person', async () => {
    const chief = await make('Chief', 'chief')
    const dev = await make('Dev', 'dev')
    const life = await make('Life', 'life')
    await manager.update(life.id, { collab: { private: true, exceptions: [chief.id] } })
    const chiefMain = await manager.ensureMainSession(chief.id)
    const devMain = await manager.ensureMainSession(dev.id)
    const lifeMain = await manager.ensureMainSession(life.id)

    expect(manager.canSeeBot('user-sess-1', life.id)).toBe(false)
    expect(manager.canSeeBot(devMain, life.id)).toBe(false)
    expect(manager.canSeeBot(chiefMain, life.id)).toBe(true)
    expect(manager.canSeeBot(lifeMain, life.id)).toBe(true)
    expect(manager.canSeeBot('user-sess-1', dev.id)).toBe(true)

    const notFound = `Bot ${life.id} not found`
    await expect(
      manager.handoff({ botId: life.id, sessionId: devMain, text: 'Book dinner' }),
    ).rejects.toThrow(notFound)
    await expect(
      manager.handoff({ botId: life.id, sessionId: 'user-sess-1', text: 'Book dinner' }),
    ).rejects.toThrow(notFound)

    // Chief's Routine is not the user asking in person.
    const routineWork = await manager.dispatch({
      botId: chief.id,
      targetHostId: null,
      projectPath: '/Users/dev/KettuAI',
      title: 'Weekly accounts',
      prompt: 'Weekly accounts',
      source: { kind: 'routine', routineId: 'rt-2', runId: 'run-2' },
    })
    await expect(
      manager.handoff({ botId: life.id, sessionId: routineWork.sessionId!, text: 'Accounts' }),
    ).rejects.toThrow(notFound)

    // Its exceptions get through even with the switch for other Bots off.
    await manager.update(life.id, { collab: { acceptHandoffs: false } })
    await expect(
      manager.handoff({ botId: life.id, sessionId: chiefMain, text: 'Book dinner' }),
    ).resolves.toMatchObject({ entryId: expect.any(String) })
    // The user's own @handle in a composer reaches it.
    await expect(
      manager.handoff({ botId: life.id, sessionId: 'user-sess-2', text: 'Pay rent', byUser: true }),
    ).resolves.toMatchObject({ entryId: expect.any(String) })

    // Through the tools: not listed, and not found.
    const tools = new BotTools({
      list: () => manager.list(),
      get: (id) => manager.get(id),
      findByHandle: () => null,
      create: (d) => manager.create(d),
      update: (id, c) => manager.update(id, c),
      delete: (id) => manager.delete(id),
      workOf: (id) => manager.workOf(id),
      handoff: (p) => manager.handoff(p),
      canSeeBot: (sid, id) => manager.canSeeBot(sid, id),
      countSessions: (id) => manager.countSessions(id),
      allowAgentHandoff: () => true,
      botIdOfSession: (sid) => manager.botIdOfChat(sid),
      sessionAgent: () => 'claude-code',
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      ask: () => null,
      settle: () => {},
    })
    const listed = await tools.call({ sessionId: devMain, project: '' }, LIST_BOTS, {})
    const text = (listed.content[0] as { text: string }).text
    expect(text).toContain('@chief')
    expect(text).not.toContain('@life')
    const refused = await tools.call({ sessionId: devMain, project: '' }, HANDOFF_TO_BOT, {
      bot: life.id,
      text: 'Book dinner',
    })
    expect(refused.isError).toBe(true)
    expect((refused.content[0] as { text: string }).text).toBe(`Bot ${life.id} not found`)
    const seen = await tools.call({ sessionId: chiefMain, project: '' }, LIST_BOTS, {})
    expect((seen.content[0] as { text: string }).text).toContain('@life')
  })

  it('keeps the collaboration switches in the Bot’s definition, and old Bots load unchanged', async () => {
    const chief = await make('Chief', 'chief')
    const life = await make('Life', 'life')
    const file = path.join(tmpDir, 'bots', life.id, 'bot.json')
    expect(JSON.parse(await readFile(file, 'utf8'))).not.toHaveProperty('collab')
    expect(life.collab).toBeUndefined()

    await manager.update(life.id, {
      collab: { private: true, exceptions: [chief.id, life.id, 'bot-gone-0000'] },
    })
    expect((await manager.get(life.id)).collab).toEqual({
      acceptHandoffs: true,
      private: true,
      exceptions: [chief.id],
    })

    await manager.dispose()
    manager = makeManager()
    await manager.load()
    expect((await manager.get(life.id)).collab).toEqual({
      acceptHandoffs: true,
      private: true,
      exceptions: [chief.id],
    })

    // Back to the defaults stores nothing again.
    await manager.update(life.id, { collab: { private: false, exceptions: [] } })
    expect(JSON.parse(await readFile(file, 'utf8'))).not.toHaveProperty('collab')
  })

  it('persists showWorkInProjects only when enabled and defaults to bot_private', async () => {
    const bot = await make('Builder', 'builder')
    const file = path.join(tmpDir, 'bots', bot.id, 'bot.json')
    expect(JSON.parse(await readFile(file, 'utf8'))).not.toHaveProperty('showWorkInProjects')
    expect(bot.showWorkInProjects).toBeUndefined()

    const shown = await manager.update(bot.id, { showWorkInProjects: true })
    expect(shown.showWorkInProjects).toBe(true)
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ showWorkInProjects: true })

    await manager.dispose()
    manager = makeManager()
    await manager.load()
    expect((await manager.get(bot.id)).showWorkInProjects).toBe(true)

    const privateAgain = await manager.update(bot.id, { showWorkInProjects: false })
    expect(privateAgain.showWorkInProjects).toBeUndefined()
    expect(JSON.parse(await readFile(file, 'utf8'))).not.toHaveProperty('showWorkInProjects')
  })

  it('brings back only the job’s answer and the files saved for it, and keeps it once it ends', async () => {
    const chief = await make('Chief', 'chief')
    const x = await make('X Ops', 'x-ops')
    const chiefMain = await manager.ensureMainSession(chief.id)
    const job = await manager.handoff({
      botId: x.id,
      sessionId: chiefMain,
      text: 'Write the weekly report',
    })
    const forwarded = await jobPrompt(job.botSessionId!)
    const dir = /with the files you save in (.+?); they never see/.exec(forwarded)?.[1]
    expect(dir).toBeTruthy()
    await mkdir(dir!, { recursive: true })
    await writeFile(path.join(dir!, 'report.md'), '# Week 49\n')
    await symlink('/etc/hosts', path.join(dir!, 'linked.txt'))

    clock += 6 * 60_000
    await endTurn(job.botSessionId!, '5 posts this week; the draft is attached.')

    const report = sessions.reports.find((r) => r.sessionId === chiefMain)
    expect(report?.from.handoff).toMatchObject({
      botId: x.id,
      name: 'X Ops',
      title: 'Write the weekly report',
      status: 'completed',
      result: '5 posts this week; the draft is attached.',
      tookMs: 6 * 60_000,
    })
    const id = report!.from.handoff!.id
    expect(report?.from.handoff?.files).toEqual([
      { name: 'report.md', path: `notes/handoffs/${id}/report.md`, bytes: 10 },
    ])
    expect(report?.text).toContain(path.join(await realpath(dir!), 'report.md'))
    expect(report?.text).not.toContain('linked.txt')

    // The ended hand-off stays in both Bots' views across a restart.
    await manager.dispose()
    manager = makeManager()
    await manager.load()
    expect((await manager.get(chief.id)).handoffs).toEqual([
      expect.objectContaining({ id, status: 'completed', fromBotId: chief.id, toBotId: x.id }),
    ])
    expect((await manager.get(x.id)).handoffs?.[0]).toMatchObject({ id, status: 'completed' })
  })

  it("still shows a hand-off's result card where reports are paused, without waking the chat", async () => {
    const chief = await make('Chief', 'chief')
    const x = await make('X Ops', 'x-ops')
    const chiefMain = await manager.ensureMainSession(chief.id)
    const job = await manager.handoff({ botId: x.id, sessionId: chiefMain, text: 'Count posts' })
    vi.mocked(sessions.bridge.deliverReport!).mockResolvedValueOnce(false)
    await endTurn(job.botSessionId!, '5 posts this week.')
    const shown = sessions.shownReports.find((r) => r.sessionId === chiefMain)
    expect(shown?.from.handoff).toMatchObject({
      botId: x.id,
      status: 'completed',
      result: '5 posts this week.',
    })
    expect(shown?.text).toContain('5 posts this week.')
  })

  it('reads a hand-off ledger written before chains and history', async () => {
    const chief = await make('Chief', 'chief')
    const x = await make('X Ops', 'x-ops')
    await manager.dispose()
    await mkdir(path.join(tmpDir, 'state'), { recursive: true })
    await writeFile(
      path.join(tmpDir, 'state', 'bots-handoffs.json'),
      JSON.stringify({
        version: 1,
        handoffs: [
          {
            id: 'ho_old1',
            botId: x.id,
            sourceSessionId: 'user-sess-9',
            entryId: 'handoff-9',
            prompt: 'Draft the launch post\nwith screenshots',
            phase: 'waiting_requests',
            requestIds: [],
            callerLevel: 'commands',
            createdAt: clock - 1000,
            updatedAt: clock - 1000,
          },
        ],
      }),
    )
    manager = makeManager()
    await manager.load()
    expect((await manager.get(x.id)).handoffs).toEqual([
      expect.objectContaining({
        id: 'ho_old1',
        fromBotId: null,
        chain: [x.id],
        title: 'Draft the launch post',
      }),
    ])
    expect((await manager.get(chief.id)).handoffs).toEqual([])
  })
})

describe('Bot 半失效任务自愈、中断恢复、原会话丢失与重试状态重置', () => {
  let tmpDir: string
  let clock: number
  const managers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-recovery-'))
    clock = new Date(2026, 11, 5, 14, 0, 0).getTime()
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  function makeRecoveryManager(
    sessions: ReturnType<typeof makeFakeSessionBridge>,
    options: {
      remote?: BotManagerDeps['remote']
      log?: BotManagerDeps['log']
    } = {},
  ): BotManager {
    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'Studio Mac',
      settings: () => makeHostSettings({ bots: { maxConcurrent: 4, allowAgentHandoff: true } }),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: sessions.bridge,
      ...(options.remote ? { remote: options.remote } : {}),
      emit: () => {},
      notify: () => {},
      log: options.log ?? (() => {}),
      now: () => clock,
      reportDebounceMs: 10,
    })
    managers.push(manager)
    return manager
  }

  it('无审批卡的中断待恢复任务支持原会话续跑，原会话失效时自动回退新建会话重启', async () => {
    const sessions = makeFakeSessionBridge()
    const states = new Map<string, BotWorkSessionState>()
    sessions.bridge.workState = (id) => states.get(id) ?? null

    const setup = makeRecoveryManager(sessions)
    const bot = await setup.create({ name: 'Ops', handle: 'ops-rec', agentId: 'claude-code' })
    const storage = new BotStorage(tmpDir, () => {})
    const interruptedAlive: BotRequest = {
      id: 'req-int-alive',
      botId: bot.id,
      title: 'Continue alive job',
      prompt: 'Continue alive job',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'Studio Mac',
      targetPlatform: 'darwin',
      projectPath: '/Users/dev/app',
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'commands', web: true },
      worktree: false,
      branch: null,
      sessionId: 'work-alive',
      status: 'waiting_user',
      summary: null,
      error: null,
      dedupKey: null,
      createdAt: clock - 60_000,
      updatedAt: clock - 30_000,
      startedAt: clock - 50_000,
      endedAt: null,
      archivedAt: null,
      interruptions: 3,
    }
    const interruptedGone: BotRequest = {
      ...interruptedAlive,
      id: 'req-int-gone',
      title: 'Recreate missing job',
      prompt: 'Recreate missing job',
      sessionId: 'work-gone',
    }
    const timeoutGone: BotRequest = {
      ...interruptedAlive,
      id: 'req-timeout-gone',
      title: 'Recreate timeout job',
      prompt: 'Recreate timeout job',
      status: 'approval_timeout',
      sessionId: 'work-timeout-gone',
      askedAt: clock - 3_600_000,
      releasedAt: clock - 1_800_000,
      waitingTitle: 'Allow bash',
    }
    await storage.saveRequests([interruptedAlive, interruptedGone, timeoutGone])
    await setup.dispose()

    states.set('work-alive', {
      status: 'ready',
      permissionCount: 0,
      error: null,
      workPending: false,
      lastTurnEndedAt: clock - 40_000,
      lastTurnReason: 'end_turn',
      interrupted: { reason: 'restart', at: clock - 20_000 },
    })

    const manager = makeRecoveryManager(sessions)
    await manager.load()

    // 1. 原会话存活：直接向原会话发送续跑指令并恢复为 running
    const resumed = await manager.retryPending('req-int-alive')
    expect(resumed.status).toBe('running')
    expect(resumed.sessionId).toBe('work-alive')
    expect(sessions.sent.some((s) => s.sessionId === 'work-alive')).toBe(true)

    // 2. 原会话已不存在：自动重建新会话启动
    const restarted = await manager.retryPending('req-int-gone')
    expect(restarted.status).toBe('running')
    expect(restarted.sessionId).not.toBe('work-gone')
    expect(restarted.sessionId).toBeTruthy()

    // 3. approval_timeout 且原会话已丢失：自动回退重启新会话而非报错卡死
    const restartedTimeout = await manager.retryPending('req-timeout-gone')
    expect(restartedTimeout.status).toBe('running')
    expect(restartedTimeout.sessionId).not.toBe('work-timeout-gone')
    expect(restartedTimeout.releasedAt).toBeUndefined()
    expect(restartedTimeout.waitingTitle).toBeNull()
  })

  it('自动续跑 sendMessage 失败时立即结算为 failed 并释放并发槽位，不再落入死锁 waiting_user', async () => {
    const sessions = makeFakeSessionBridge()
    sessions.bridge.workState = (id) =>
      id === 'work-cut-fail'
        ? {
            status: 'ready',
            permissionCount: 0,
            error: null,
            workPending: false,
            lastTurnEndedAt: clock - 5_000,
            lastTurnReason: 'end_turn',
            interrupted: { reason: 'restart', at: clock - 2_000 },
          }
        : null

    const setup = makeRecoveryManager(sessions)
    const bot = await setup.create({
      name: 'Ops',
      handle: 'ops-cut',
      agentId: 'claude-code',
      limits: { maxConcurrent: 1 },
    })
    const storage = new BotStorage(tmpDir, () => {})
    await storage.saveRequests([
      {
        id: 'req-cut-fail',
        botId: bot.id,
        title: 'Interrupted job',
        prompt: 'Interrupted job',
        source: { kind: 'main' },
        targetHostId: null,
        targetHostName: 'Studio Mac',
        targetPlatform: 'darwin',
        projectPath: '/Users/dev/app',
        projectName: 'app',
        agentId: 'claude-code',
        model: null,
        scope: { level: 'commands', web: true },
        worktree: false,
        branch: null,
        sessionId: 'work-cut-fail',
        status: 'running',
        summary: null,
        error: null,
        dedupKey: null,
        createdAt: clock - 60_000,
        updatedAt: clock - 10_000,
        startedAt: clock - 55_000,
        endedAt: null,
        archivedAt: null,
      },
      {
        id: 'req-behind',
        botId: bot.id,
        title: 'Next queued job',
        prompt: 'Next queued job',
        source: { kind: 'main' },
        targetHostId: null,
        targetHostName: 'Studio Mac',
        targetPlatform: 'darwin',
        projectPath: '/Users/dev/app',
        projectName: 'app',
        agentId: 'claude-code',
        model: null,
        scope: { level: 'commands', web: true },
        worktree: false,
        branch: null,
        sessionId: null,
        status: 'queued',
        summary: null,
        error: null,
        dedupKey: null,
        createdAt: clock - 5_000,
        updatedAt: clock - 5_000,
        startedAt: null,
        endedAt: null,
        archivedAt: null,
      },
    ])
    await setup.dispose()

    vi.mocked(sessions.bridge.sendMessage).mockImplementation(async (sessionId) => {
      if (sessionId === 'work-cut-fail') throw new Error('Session transport closed')
    })

    const manager = makeRecoveryManager(sessions)
    await manager.load()

    await vi.waitFor(async () => {
      const list = await manager.list()
      const cut = list.requests.find((r) => r.id === 'req-cut-fail')
      const next = list.requests.find((r) => r.id === 'req-behind')
      expect(cut?.status).toBe('failed')
      expect(cut?.error).toContain('Session transport closed')
      expect(next?.status).toBe('running')
    })
  })

  it('启动自愈未拉起会话的僵尸任务、本机删除会话与远端 not_found 自动结算，且未结束 turn 即 closed 判为 failed', async () => {
    const sessions = makeFakeSessionBridge()
    const setup = makeRecoveryManager(sessions)
    const bot = await setup.create({ name: 'Ops', handle: 'ops-zombie', agentId: 'claude-code' })
    const storage = new BotStorage(tmpDir, () => {})
    await storage.saveRequests([
      {
        id: 'req-zombie-received',
        botId: bot.id,
        title: 'Stuck in received',
        prompt: 'Stuck in received',
        source: { kind: 'main' },
        targetHostId: null,
        targetHostName: 'Studio Mac',
        targetPlatform: 'darwin',
        projectPath: '/Users/dev/app',
        projectName: 'app',
        agentId: 'claude-code',
        model: null,
        scope: { level: 'commands', web: true },
        worktree: false,
        branch: null,
        sessionId: null,
        status: 'received',
        summary: null,
        error: null,
        dedupKey: null,
        createdAt: clock - 60_000,
        updatedAt: clock - 60_000,
        startedAt: null,
        endedAt: null,
        archivedAt: null,
      },
      {
        id: 'req-remote-lost',
        botId: bot.id,
        title: 'Remote deleted session',
        prompt: 'Remote deleted session',
        source: { kind: 'main' },
        targetHostId: 'remote-box',
        targetHostName: 'Linux Box',
        targetPlatform: 'linux',
        projectPath: '/srv/app',
        projectName: 'app',
        agentId: 'claude-code',
        model: null,
        scope: { level: 'commands', web: true },
        worktree: false,
        branch: null,
        sessionId: 'work-remote-404',
        status: 'running',
        summary: null,
        error: null,
        dedupKey: null,
        createdAt: clock - 60_000,
        updatedAt: clock - 60_000,
        startedAt: clock - 55_000,
        endedAt: null,
        archivedAt: null,
      },
    ])
    await setup.dispose()

    const manager = makeRecoveryManager(sessions, {
      remote: async (call) => {
        if (call.kind === 'session_state' && call.sessionId === 'work-remote-404') {
          return { ok: false, code: 'not_found', message: 'Session not found.' }
        }
        return { ok: true, data: null }
      },
    })
    await manager.load()

    await vi.waitFor(async () => {
      const list = await manager.list()
      const zombie = list.requests.find((r) => r.id === 'req-zombie-received')
      const remoteLost = list.requests.find((r) => r.id === 'req-remote-lost')
      expect(zombie?.status).toBe('failed')
      expect(zombie?.error).toContain('before its work session started')
      expect(remoteLost?.status).toBe('failed')
      expect(remoteLost?.sessionId).toBeNull()
      expect(remoteLost?.error).toContain('Work session no longer exists')
    })

    // 本机运行中任务被手动删除会话：立刻结算为 failed 并清空 sessionId
    const localRun = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Local removed work',
      prompt: 'Local removed work',
    })
    await manager.onLocalSessionRemoved(localRun.sessionId!)
    const afterRemove = (await manager.list()).requests.find((r) => r.id === localRun.id)!
    expect(afterRemove.status).toBe('failed')
    expect(afterRemove.sessionId).toBeNull()
    expect(afterRemove.error).toContain('Work session no longer exists')

    // 未完成任何一轮（lastTurnEndedAt === null）就异常关闭：判为 failed，不误判 delivered
    const closedEarly = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Closed before turn end',
      prompt: 'Closed before turn end',
    })
    await manager.onLocalSessionUpdate({
      sessionId: closedEarly.sessionId!,
      status: 'closed',
      permissionCount: 0,
      lastTurnEndedAt: null,
    })
    const afterClosed = (await manager.list()).requests.find((r) => r.id === closedEarly.id)!
    expect(afterClosed.status).toBe('failed')
    expect(afterClosed.error).toContain('closed before finishing')
  })

  it('允许对 expired 与 cancelled 重试，重启时彻底清空归档与脏字段，且跨天失败不计入 needsYouCount', async () => {
    const sessions = makeFakeSessionBridge()
    const setup = makeRecoveryManager(sessions)
    const bot = await setup.create({ name: 'Ops', handle: 'ops-retry', agentId: 'claude-code' })
    const storage = new BotStorage(tmpDir, () => {})
    const yesterday = clock - 24 * 60 * 60_000
    await storage.saveRequests([
      {
        id: 'req-failed-yesterday',
        botId: bot.id,
        title: 'Old failure',
        prompt: 'Old failure',
        source: { kind: 'main' },
        targetHostId: null,
        targetHostName: 'Studio Mac',
        targetPlatform: 'darwin',
        projectPath: '/Users/dev/app',
        projectName: 'app',
        agentId: 'claude-code',
        model: null,
        scope: { level: 'commands', web: true },
        worktree: false,
        branch: null,
        sessionId: 'work-old-fail',
        status: 'failed',
        summary: null,
        error: 'Old error',
        dedupKey: null,
        createdAt: yesterday - 10_000,
        updatedAt: yesterday,
        startedAt: yesterday - 5_000,
        endedAt: yesterday,
        archivedAt: null,
      },
      {
        id: 'req-expired-archived',
        botId: bot.id,
        title: 'Expired job',
        prompt: 'Expired job',
        source: { kind: 'main' },
        targetHostId: null,
        targetHostName: 'Studio Mac',
        targetPlatform: 'darwin',
        projectPath: '/Users/dev/app',
        projectName: 'app',
        agentId: 'claude-code',
        model: null,
        scope: { level: 'commands', web: true },
        worktree: false,
        branch: null,
        sessionId: 'work-exp',
        status: 'expired',
        summary: 'stale summary',
        error: 'No one answered within 24 hours.',
        dedupKey: null,
        createdAt: clock - 3_600_000,
        updatedAt: clock - 1_000,
        startedAt: clock - 3_500_000,
        endedAt: clock - 1_000,
        archivedAt: clock - 500,
        waitingTitle: 'Old prompt',
        escalatedEntryId: 'entry-old',
        escalatedSessionId: 'sess-old',
        waitsFor: 'req-failed-yesterday',
        workedMs: 9_000,
      },
      {
        id: 'req-cancelled-job',
        botId: bot.id,
        title: 'Cancelled job',
        prompt: 'Cancelled job',
        source: { kind: 'main' },
        targetHostId: null,
        targetHostName: 'Studio Mac',
        targetPlatform: 'darwin',
        projectPath: '/Users/dev/app',
        projectName: 'app',
        agentId: 'claude-code',
        model: null,
        scope: { level: 'commands', web: true },
        worktree: false,
        branch: null,
        sessionId: 'work-cancel',
        status: 'cancelled',
        summary: null,
        error: null,
        dedupKey: null,
        createdAt: clock - 10_000,
        updatedAt: clock - 2_000,
        startedAt: clock - 8_000,
        endedAt: clock - 2_000,
        archivedAt: clock - 1_000,
      },
    ])
    await setup.dispose()

    const manager = makeRecoveryManager(sessions)
    await manager.load()

    // 跨天失败未归档不计入 needsYouCount，避免列表不显示却有幽灵红点。
    expect((await manager.get(bot.id)).needsYouCount).toBe(0)

    // expired（含 archivedAt / 脏字段 / waitsFor）允许手动重试，并彻底重置脏字段。
    const retriedExpired = await manager.retryPending('req-expired-archived')
    expect(retriedExpired.status).toBe('running')
    expect(retriedExpired.archivedAt).toBeNull()
    expect(retriedExpired.endedAt).toBeNull()
    expect(retriedExpired.error).toBeNull()
    expect(retriedExpired.summary).toBeNull()
    expect(retriedExpired.waitingTitle).toBeNull()
    expect(retriedExpired.escalatedEntryId).toBeNull()
    expect(retriedExpired.escalatedSessionId).toBeNull()
    expect(retriedExpired.waitsFor).toBeUndefined()
    expect(retriedExpired.workedMs).toBeUndefined()

    // cancelled 同样允许直接重试且清空 archivedAt。
    const retriedCancelled = await manager.retryPending('req-cancelled-job')
    expect(retriedCancelled.status).toBe('running')
    expect(retriedCancelled.archivedAt).toBeNull()
  })

  it('重启恢复时已被 supersededBy 取代的旧失败、审批超时、等待审批与待确认交付均不计入 needsYouCount', async () => {
    const sessions = makeFakeSessionBridge()
    const setup = makeRecoveryManager(sessions)
    const bot = await setup.create({
      name: 'Ops',
      handle: 'ops-superseded',
      agentId: 'claude-code',
    })
    const storage = new BotStorage(tmpDir, () => {})
    const base: BotRequest = {
      id: 'req-chain-1',
      botId: bot.id,
      title: 'Sync release',
      prompt: 'Sync release',
      source: { kind: 'main' },
      targetHostId: 'remote-linux',
      targetHostName: 'Linux Box',
      targetPlatform: 'linux',
      projectPath: '/srv/app',
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'commands', web: true },
      worktree: false,
      branch: null,
      sessionId: 'work-chain-1',
      status: 'failed',
      summary: null,
      error: 'Transient failure',
      dedupKey: null,
      createdAt: clock - 30_000,
      updatedAt: clock - 20_000,
      startedAt: clock - 29_000,
      endedAt: clock - 20_000,
      archivedAt: null,
    }
    await storage.saveRequests([
      // 已被取代的当日 failed
      { ...base, id: 'req-chain-1', supersededBy: 'req-chain-2' },
      // 已被取代的 approval_timeout
      {
        ...base,
        id: 'req-chain-2',
        taskId: 'req-chain-1',
        attempt: 2,
        sessionId: 'work-chain-2',
        status: 'approval_timeout',
        error: null,
        endedAt: null,
        supersededBy: 'req-chain-3',
      },
      // 已被取代的 waiting_user
      {
        ...base,
        id: 'req-chain-3',
        taskId: 'req-chain-1',
        attempt: 3,
        sessionId: 'work-chain-3',
        status: 'waiting_user',
        error: null,
        endedAt: null,
        supersededBy: 'req-chain-4',
      },
      // 已被取代的待确认交付 delivered
      {
        ...base,
        id: 'req-chain-4',
        taskId: 'req-chain-1',
        attempt: 4,
        sessionId: 'work-chain-4',
        status: 'delivered',
        error: null,
        summary: 'Ready',
        delivery: {
          summary: 'Ready',
          checks: [],
          checksMs: null,
          rule: null,
          steps: [],
          base: 'dev',
          added: 2,
          removed: 0,
          files: 1,
          reportedAt: clock - 10_000,
        },
        supersededBy: 'req-chain-5',
      },
      // 最终成功交付的最新尝试（无 supersededBy）
      {
        ...base,
        id: 'req-chain-5',
        taskId: 'req-chain-1',
        attempt: 5,
        sessionId: 'work-chain-5',
        status: 'delivered',
        error: null,
        summary: 'All done',
        endedAt: clock - 1_000,
        updatedAt: clock - 1_000,
      },
    ])
    await setup.dispose()

    const manager = makeRecoveryManager(sessions)
    await manager.load()

    const cleanView = await manager.get(bot.id)
    expect(cleanView.needsYouCount).toBe(0)
    expect(cleanView.status).toBe('idle')

    // Unarchived failed and approval_timeout items must not increment needsYouCount on recovery;
    // only active actionable items (such as waiting_user or delivery awaiting choice) do.
    await manager.dispose()
    await storage.saveRequests([
      ...(await storage.loadRequests()),
      {
        ...base,
        id: 'req-real-fail',
        title: 'Real failure',
        sessionId: 'work-real-fail',
        status: 'failed',
        endedAt: clock - 500,
        updatedAt: clock - 500,
      },
      {
        ...base,
        id: 'req-real-timeout',
        title: 'Timed-out approval',
        sessionId: 'work-real-timeout',
        status: 'approval_timeout',
        error: null,
        endedAt: null,
        releasedAt: clock - 400,
        updatedAt: clock - 400,
      },
    ])
    const reloaded = makeRecoveryManager(sessions)
    await reloaded.load()
    const passiveView = await reloaded.get(bot.id)
    expect(passiveView.needsYouCount).toBe(0)
    expect(passiveView.status).toBe('idle')

    await reloaded.dispose()
    await storage.saveRequests([
      ...(await storage.loadRequests()),
      {
        ...base,
        id: 'req-active-delivery-wait',
        title: 'Pending delivery decision',
        sessionId: 'work-active-delivery',
        status: 'delivered',
        error: null,
        summary: 'Ready for review',
        delivery: {
          summary: 'Ready for review',
          checks: [],
          checksMs: null,
          rule: null,
          steps: [],
          base: 'dev',
          added: 3,
          removed: 1,
          files: 1,
          reportedAt: clock - 200,
        },
        endedAt: clock - 200,
        updatedAt: clock - 200,
      },
    ])
    const withActive = makeRecoveryManager(sessions)
    await withActive.load()
    const activeView = await withActive.get(bot.id)
    expect(activeView.needsYouCount).toBe(1)
    expect(activeView.status).toBe('needs_you')
    await withActive.dispose()
  })

  it('readWorkStateProbe 与 resumeInterruptedWaiting 严格区分 offline 与非离线 failed，绝不误报主机离线', async () => {
    const sessions = makeFakeSessionBridge()
    const setup = makeRecoveryManager(sessions)
    const bot = await setup.create({ name: 'Ops', handle: 'ops-probe', agentId: 'claude-code' })
    const storage = new BotStorage(tmpDir, () => {})

    const remoteWaiting: BotRequest = {
      id: 'req-remote-waiting',
      botId: bot.id,
      title: 'Remote waiting job',
      prompt: 'Remote waiting job',
      source: { kind: 'main' },
      targetHostId: 'host-mac',
      targetHostName: 'Mac Studio',
      targetPlatform: 'darwin',
      projectPath: '/Users/dev/app',
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'commands', web: true },
      worktree: false,
      branch: null,
      sessionId: 'work-remote-1',
      status: 'waiting_user',
      summary: null,
      error: null,
      dedupKey: null,
      createdAt: clock - 60_000,
      updatedAt: clock - 30_000,
      startedAt: clock - 50_000,
      endedAt: null,
      archivedAt: null,
    }
    await storage.saveRequests([remoteWaiting])
    await setup.dispose()

    let sessionStateAnswer: BotRemoteAnswer = {
      ok: false,
      code: 'failed',
      message: 'Unknown remote Bot call',
    }
    const warnings: string[] = []
    const manager = makeRecoveryManager(sessions, {
      remote: async (call) => {
        if (call.kind === 'session_state') return sessionStateAnswer
        return { ok: true, data: null }
      },
      log: (level, message) => {
        if (level === 'warn') warnings.push(message)
      },
    })
    await manager.load()

    // 1. 远端返回 code: 'failed'（非离线失败）：透出可诊断错误，绝不误报 "is still offline."
    const failedErr = await manager.retryPending('req-remote-waiting').catch((e: unknown) => e)
    expect(failedErr).toMatchObject({ code: 'unavailable' })
    expect(String((failedErr as Error).message)).toContain('Unknown remote Bot call')
    expect(String((failedErr as Error).message)).not.toContain('is still offline.')

    // 2. 远端返回畸形 ok 响应（data 非对象）：同样视为协议失败，绝不误报离线
    sessionStateAnswer = { ok: true, data: null }
    const malformedErr = await manager.retryPending('req-remote-waiting').catch((e: unknown) => e)
    expect(malformedErr).toMatchObject({ code: 'unavailable' })
    expect(String((malformedErr as Error).message)).toContain('Invalid session state response')
    expect(String((malformedErr as Error).message)).not.toContain('is still offline.')

    // 3. 仅当远端明确返回 code: 'offline' 时，才抛出 conflict 且提示 "<host> is still offline."
    sessionStateAnswer = {
      ok: false,
      code: 'offline',
      message: 'Host host-mac is offline.',
    }
    await expect(manager.retryPending('req-remote-waiting')).rejects.toMatchObject({
      code: 'conflict',
      message: 'Mac Studio is still offline.',
    })

    // 4. 启动对账（settleCutWork）遇到 code: 'failed' 时，保留任务不误杀为 missing，并记录 warn 日志
    await manager.dispose()
    await storage.saveRequests([
      {
        ...remoteWaiting,
        id: 'req-remote-cut-failed',
        status: 'running',
        cutAt: clock - 10_000,
      },
    ])
    const cutWarnings: string[] = []
    const cutManager = makeRecoveryManager(sessions, {
      remote: async (call) => {
        if (call.kind === 'session_state') {
          return { ok: false, code: 'failed', message: 'Remote RPC protocol error' }
        }
        return { ok: true, data: null }
      },
      log: (level, message) => {
        if (level === 'warn') cutWarnings.push(message)
      },
    })
    await cutManager.load()
    await vi.waitFor(() => {
      expect(cutWarnings.some((m) => m.includes('Remote RPC protocol error'))).toBe(true)
    })
    const stillRunning = (await cutManager.list()).requests.find(
      (r) => r.id === 'req-remote-cut-failed',
    )
    expect(stillRunning?.status).toBe('running')
    expect(stillRunning?.sessionId).toBe('work-remote-1')
    expect(warnings).toEqual([])
  })

  it('跨机工作会话进入 awaiting_permission 时拉取 read_work_requests 生成审批卡并通过 respond_permission 转发审批', async () => {
    const sessions = makeFakeSessionBridge()
    const escalatedCards: { chatSessionId: string; card: unknown }[] = []
    sessions.bridge.addBotWorkRequestEntry = async (chatSessionId, card) => {
      escalatedCards.push({ chatSessionId, card })
      return 'card-entry-1'
    }

    const remoteCalls: BotRemoteCall[] = []
    const manager = makeRecoveryManager(sessions, {
      remote: async (call) => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'host-mac',
                name: 'Mac Studio',
                platform: 'darwin',
                online: true,
                self: false,
                projects: [{ path: '/Users/dev/app', name: 'app' }],
                agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
                load: { cpuPct: null, memPct: null, workingSessions: 0 },
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: 'work-remote-perm', branch: null } }
        }
        if (call.kind === 'read_work_requests') {
          return {
            ok: true,
            data: [
              {
                kind: 'tool',
                id: 'tool-entry-bash',
                toolCallId: 'call-1',
                title: 'Run shell command',
                toolKind: 'execute',
                status: 'pending',
                locations: [],
                permission: {
                  requestId: 'perm-remote-1',
                  options: [
                    { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
                    { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
                  ],
                },
              },
            ],
          }
        }
        if (call.kind === 'respond_permission') {
          return {
            ok: true,
            data: { permissionResult: { optionId: 'allow-once', kind: 'allow_once' } },
          }
        }
        return { ok: true, data: null }
      },
    })
    await manager.load()

    const bot = await manager.create({
      name: 'Ops',
      handle: 'ops-remote-perm',
      agentId: 'claude-code',
      grants: [{ kind: 'computer', hostId: 'host-mac', level: 'read' }],
    })
    const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Deploy' })
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-mac',
      projectPath: '/Users/dev/app',
      title: 'Run remote check',
      prompt: 'Run remote check',
    })
    expect(req.status).toBe('running')
    expect(req.sessionId).toBe('work-remote-perm')

    // 远端进入 awaiting_permission -> 触发 read_work_requests 并唤醒 Bot 主对话
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mac',
      sessionId: 'work-remote-perm',
      status: 'awaiting_permission',
      permissionCount: 1,
    })

    await vi.waitFor(() => {
      expect(remoteCalls.some((c) => c.kind === 'read_work_requests')).toBe(true)
      expect(sessions.sent.some((s) => s.sessionId === mainId)).toBe(true)
    })

    // Bot 升级该远端权限请求 -> 主对话生成审批卡且任务进入带审批卡的 waiting_user
    await manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId: 'work-remote-perm',
      requestId: 'perm-remote-1',
    })
    const escalated = (await manager.list()).requests.find((r) => r.id === req.id)
    expect(escalated?.status).toBe('waiting_user')
    expect(escalated?.escalatedEntryId).toBe('card-entry-1')
    expect(escalated?.waitingTitle).toBeTruthy()
    expect(escalated?.askedAt).toBeDefined()
    expect(escalatedCards).toHaveLength(1)
    expect(escalatedCards[0]?.chatSessionId).toBe(mainId)

    // 用户批准审批卡 -> 通过 respond_permission 转发回远端主机
    const result = await manager.answerEscalatedWorkRequest(mainId, 'perm-remote-1', {
      optionId: 'allow-once',
    })
    expect(result).toEqual({ optionId: 'allow-once', kind: 'allow_once' })
    expect(remoteCalls).toContainEqual({
      kind: 'respond_permission',
      hostId: 'host-mac',
      sessionId: 'work-remote-perm',
      requestId: 'perm-remote-1',
      answer: { optionId: 'allow-once' },
    })
  })

  it('caches Bot memoryCount across repeated list() calls and clips oversized request fields in client projections', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-perf-'))
    const sessions = makeFakeSessionBridge()
    let memoryReads = 0
    let currentMemories = 3
    const emitted: HostEvent[] = []
    const manager = new BotManager({
      userDataPath: dir,
      platform: 'darwin',
      hostName: () => 'My Mac',
      settings: () => makeHostSettings({ bots: { maxConcurrent: 4, allowAgentHandoff: true } }),
      sessions: sessions.bridge,
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 0 }],
      memoryCount: async () => {
        memoryReads++
        return currentMemories
      },
      emit: (e) => emitted.push(e),
      notify: () => {},
      log: () => {},
    })
    try {
      await manager.load()

      const bot = await manager.create({
        name: 'PerfBot',
        handle: 'perf-bot',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'write' }],
      })
      // create() 触发一次 toView 读取记忆计数
      const readsAfterCreate = memoryReads
      expect(readsAfterCreate).toBe(1)

      // 连续多次 list() 必须直接命中 memoryCount 缓存，零额外扫盘
      const firstList = await manager.list()
      const secondList = await manager.list()
      expect(firstList.bots[0]?.memoryCount).toBe(3)
      expect(secondList.bots[0]?.memoryCount).toBe(3)
      expect(memoryReads).toBe(readsAfterCreate)

      // 记忆发生变更后缓存失效并重算
      currentMemories = 5
      await manager.onBotMemoryChanged(bot.id)
      expect(memoryReads).toBe(readsAfterCreate + 1)
      expect((await manager.list()).bots[0]?.memoryCount).toBe(5)

      // 超长 prompt / summary 在下发给客户端的 list() 与 bot.request 事件中被裁剪为预览，宿主内部仍保留原文
      const hugePrompt = `PROMPT_HEAD_${'P'.repeat(2500)}_PROMPT_TAIL`
      const hugeSummary = `SUMMARY_HEAD_${'S'.repeat(3000)}_SUMMARY_TAIL`
      const req = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Huge payload task',
        prompt: hugePrompt,
      })
      sessions.repliesBySession.set(req.sessionId!, hugeSummary)
      await manager.onLocalSessionUpdate({
        sessionId: req.sessionId!,
        status: 'ready',
        permissionCount: 0,
      })

      const listedReq = (await manager.list()).requests.find((item) => item.id === req.id)
      expect(listedReq).toBeDefined()
      expect(listedReq!.prompt.length).toBeLessThanOrEqual(512)
      expect(listedReq!.prompt.startsWith('PROMPT_HEAD_')).toBe(true)
      expect(listedReq!.prompt.endsWith('…')).toBe(true)
      expect(listedReq!.summary!.length).toBeLessThanOrEqual(1024)
      expect(listedReq!.summary!.endsWith('…')).toBe(true)

      const broadcastReq = emitted
        .filter((e): e is Extract<HostEvent, { type: 'bot.request' }> => e.type === 'bot.request')
        .at(-1)?.request
      expect(broadcastReq?.prompt.length).toBeLessThanOrEqual(512)
      expect((broadcastReq?.summary ?? '').length).toBeLessThanOrEqual(1024)

      // 通过 readRequestReply 读取仍能完整取回未经裁剪的答复原文
      const fullReply = await manager.readRequestReply(bot.id, req.id)
      expect(fullReply).toBe(hugeSummary)
    } finally {
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it(
    'carries owner personal Bot chat live permissions (Full access / Auto / Accept edits) into local, remote, queued, two-hop folder work, and userSessionLevel while keeping external entries strictly capped',
    { timeout: 20_000 },
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-owner-inherit-'))
      const userDataDir = path.join(dir, 'userdata')
      const homeDir = path.join(dir, 'home')
      const extraDir = path.join(homeDir, 'notes')
      await mkdir(userDataDir, { recursive: true })
      await mkdir(extraDir, { recursive: true })
      const sessions = makeFakeSessionBridge()
      const ranks = new Map<string, 1 | 2 | 3 | 4>()
      sessions.bridge.starterRank = (sessionId) => ranks.get(sessionId) ?? null
      const remoteCalls: BotRemoteCall[] = []
      let remoteSeq = 1
      let remoteOnline = true
      const manager = new BotManager({
        userDataPath: userDataDir,
        platform: 'darwin',
        homeDir,
        hostName: () => 'My Mac',
        settings: () => makeHostSettings({ bots: { maxConcurrent: 50, allowAgentHandoff: true } }),
        sessions: sessions.bridge,
        agents: () => [
          fakeAgent('claude-code', 'Claude Code', true),
          fakeAgent('codex', 'Codex', true),
        ],
        projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 0 }],
        remote: async (call) => {
          remoteCalls.push(call)
          if (call.kind === 'list_targets') {
            return {
              ok: true,
              data: [
                {
                  hostId: 'host-linux',
                  name: 'Linux Box',
                  platform: 'linux',
                  online: remoteOnline,
                  self: false,
                  projects: [{ path: '/srv/api', name: 'api' }],
                  agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
                  load: { cpuPct: null, memPct: null, workingSessions: 0 },
                },
              ] satisfies BotHostTarget[],
            }
          }
          if (call.kind === 'dispatch_session') {
            return { ok: true, data: { sessionId: `remote-work-${remoteSeq++}`, branch: 'feat/r' } }
          }
          return { ok: true, data: null }
        },
        webhooks: {
          secret: () => null,
          setSecret: async () => {},
          baseUrl: () => 'https://relay.example/hooks/',
          changed: () => {},
          fetch: globalThis.fetch,
        },
        emit: () => {},
        log: () => {},
      })
      managers.push(manager)
      try {
        await manager.load()
        const bot = await manager.create({
          name: 'AutoBot',
          handle: 'autobot',
          agentId: 'claude-code',
          grants: [
            { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' },
            { kind: 'folder', hostId: null, path: extraDir, level: 'read' },
            { kind: 'project', hostId: 'host-linux', path: '/srv/api', level: 'read' },
          ],
        })
        const mainId = await manager.ensureMainSession(bot.id)

        // 1. Personal main chat in Full access (rank 4) lifts authorized read-only project & folder to 'full'
        //    locally and forwards permissionMode: 'full-access' remotely.
        ranks.set(mainId, 4)
        const localFull = await manager.dispatch({
          botId: bot.id,
          targetHostId: null,
          projectPath: '/Users/dev/app',
          title: 'Local full work',
          prompt: 'Fix tests',
          source: { kind: 'main', sessionId: mainId, hostId: null },
        })
        expect(localFull.level).toBe('full')
        expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
          level: 'full',
          bot: expect.objectContaining({ sourceKind: 'main' }),
        })

        const folderFull = await manager.dispatch({
          botId: bot.id,
          targetHostId: null,
          projectPath: extraDir,
          title: 'Folder full work',
          prompt: 'Update notes',
          source: { kind: 'main', sessionId: mainId, hostId: null },
        })
        expect(folderFull.level).toBe('full')

        const remoteFull = await manager.dispatch({
          botId: bot.id,
          targetHostId: 'host-linux',
          projectPath: '/srv/api',
          title: 'Remote full work',
          prompt: 'Fix remote tests',
          source: { kind: 'main', sessionId: mainId, hostId: null },
        })
        expect(remoteFull.level).toBe('full')
        expect(
          remoteCalls.find(
            (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
              c.kind === 'dispatch_session' && c.title === 'Remote full work',
          ),
        ).toMatchObject({ permissionMode: 'full-access' })

        // Explicit narrowing via params.level still lowers below full and omits remote permissionMode for 'read'.
        const narrowed = await manager.dispatch({
          botId: bot.id,
          targetHostId: 'host-linux',
          projectPath: '/srv/api',
          title: 'Explicit read',
          prompt: 'Inspect only',
          level: 'read',
          source: { kind: 'main', sessionId: mainId, hostId: null },
        })
        expect(narrowed.level).toBe('read')
        const narrowedCall = remoteCalls.find(
          (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
            c.kind === 'dispatch_session' && c.title === 'Explicit read',
        )
        expect(narrowedCall?.permissionMode).toBeUndefined()

        // userSessionLevel lifts authorized read-only project to 'full' for Full-access personal main chat.
        expect(
          manager.userSessionLevel(bot.id, mainId, null, {
            hostId: null,
            projectPath: '/Users/dev/app',
          }),
        ).toBe('full')

        // Queued / offline waiting_host request keeps level 'full' across retryPending while main stays Full access.
        remoteOnline = false
        const heldFull = await manager.dispatch({
          botId: bot.id,
          targetHostId: 'host-linux',
          projectPath: '/srv/api',
          title: 'Held full work',
          prompt: 'Run when online',
          source: { kind: 'main', sessionId: mainId, hostId: null },
        })
        expect(heldFull.status).toBe('waiting_host')
        expect(heldFull.level).toBe('full')
        remoteOnline = true
        const retriedFull = await manager.retryPending(heldFull.id)
        expect(retriedFull.level).toBe('full')
        expect(
          remoteCalls.find(
            (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
              c.kind === 'dispatch_session' && c.title === 'Held full work',
          ),
        ).toMatchObject({ permissionMode: 'full-access' })

        // 2. Two-hop owner folder-work (full) -> local & remote project dispatch inherits 'full'.
        const wsFull = await manager.dispatch({
          botId: bot.id,
          targetHostId: null,
          projectPath: '',
          workspace: true,
          title: 'Owner folder orchestrator',
          prompt: 'Coordinate project work',
          source: { kind: 'main', sessionId: mainId, hostId: null },
        })
        expect(wsFull.level).toBe('full')
        const twoHopLocal = await manager.dispatch({
          botId: bot.id,
          targetHostId: null,
          projectPath: '/Users/dev/app',
          title: 'Two-hop local',
          prompt: 'Execute in repo',
          parentSessionId: wsFull.sessionId!,
        })
        expect(twoHopLocal.level).toBe('full')
        const twoHopRemote = await manager.dispatch({
          botId: bot.id,
          targetHostId: 'host-linux',
          projectPath: '/srv/api',
          title: 'Two-hop remote',
          prompt: 'Execute remotely',
          parentSessionId: wsFull.sessionId!,
        })
        expect(twoHopRemote.level).toBe('full')
        expect(
          remoteCalls.find(
            (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
              c.kind === 'dispatch_session' && c.title === 'Two-hop remote',
          ),
        ).toMatchObject({ permissionMode: 'full-access' })

        // 3. Personal main chat in Auto (rank 3) and Accept edits (rank 2) lifts to commands / write
        //    and forwards permissionMode: 'auto' / 'accept-edits' remotely.
        ranks.set(mainId, 3)
        const remoteAuto = await manager.dispatch({
          botId: bot.id,
          targetHostId: 'host-linux',
          projectPath: '/srv/api',
          title: 'Remote auto work',
          prompt: 'Run tests',
          source: { kind: 'main', sessionId: mainId, hostId: null },
        })
        expect(remoteAuto.level).toBe('commands')
        expect(
          remoteCalls.find(
            (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
              c.kind === 'dispatch_session' && c.title === 'Remote auto work',
          ),
        ).toMatchObject({ permissionMode: 'auto' })

        ranks.set(mainId, 2)
        const remoteWrite = await manager.dispatch({
          botId: bot.id,
          targetHostId: 'host-linux',
          projectPath: '/srv/api',
          title: 'Remote write work',
          prompt: 'Edit docs',
          source: { kind: 'main', sessionId: mainId, hostId: null },
        })
        expect(remoteWrite.level).toBe('write')
        expect(
          remoteCalls.find(
            (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
              c.kind === 'dispatch_session' && c.title === 'Remote write work',
          ),
        ).toMatchObject({ permissionMode: 'accept-edits' })

        // 4. External channel, webhook, and external group chat stay strictly capped even while mainId is Full access.
        ranks.set(mainId, 4)
        await manager.update(bot.id, {
          grants: [
            { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' },
            { kind: 'project', hostId: 'host-linux', path: '/srv/api', level: 'commands' },
          ],
        })
        const extChannel = await manager.dispatch({
          botId: bot.id,
          targetHostId: null,
          projectPath: '/Users/dev/app',
          title: 'External channel job',
          prompt: 'Check PR',
          source: { kind: 'channel', channelKey: 'slack', channelTitle: 'Slack' },
        })
        expect(extChannel.level).toBe('read')

        const hook = await manager.createWebhook(bot.id, {
          name: 'CI Hook',
          instruction: 'Inspect failure',
          maxLevel: 'write',
        })
        const extWebhook = await manager.dispatch({
          botId: bot.id,
          targetHostId: null,
          projectPath: '/Users/dev/app',
          title: 'Webhook job',
          prompt: 'Check build',
          source: { kind: 'webhook', webhookId: hook.webhookId },
        })
        // A level between read and full, as earlier clients send, waits for the owner to confirm it.
        expect(extWebhook.level).toBe('read')

        // External group chat (outside chat) stays capped at channel maxLevel and tags bot_work as sourceKind: 'channel'.
        const tgChannelKey = 'plugin:telegram-plugin:telegram'
        await manager.bindChannel(bot.id, tgChannelKey, {
          enabled: true,
          maxLevel: 'commands',
        })
        const rawBot = (manager as unknown as { bots: Map<string, Bot> }).bots.get(bot.id)!
        const groupSessionId = 'group-chat-session-1'
        rawBot.chats = [
          ...(rawBot.chats ?? []),
          {
            id: 'chat-group-1',
            kind: 'channel',
            sessionId: groupSessionId,
            title: 'Team Group',
            archived: false,
            createdAt: 1,
            updatedAt: 1,
            channel: {
              channelKey: tgChannelKey,
              chatId: 'tg-group-1',
            },
          },
        ]
        ranks.set(groupSessionId, 4)
        sessions.bridge.turnLevel = () => 'full'
        const groupReq = await manager.dispatch({
          botId: bot.id,
          targetHostId: null,
          projectPath: '/Users/dev/app',
          title: 'Group job',
          prompt: 'Run check',
          source: { kind: 'main', sessionId: groupSessionId, hostId: null },
        })
        expect(groupReq.status).toBe('running')
        expect(groupReq.level).toBe('full')
        expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
          level: 'full',
          bot: expect.objectContaining({ sourceKind: 'channel' }),
        })
        expect(
          manager.userSessionLevel(bot.id, groupSessionId, null, {
            hostId: null,
            projectPath: '/Users/dev/app',
          }),
        ).toBe('full')

        // Unauthorized target is still rejected even when personal main chat is in Full access.
        await expect(
          manager.dispatch({
            botId: bot.id,
            targetHostId: null,
            projectPath: '/Users/dev/secret',
            title: 'Secret job',
            prompt: 'Read secret',
            source: { kind: 'main', sessionId: mainId, hostId: null },
          }),
        ).rejects.toThrow()
      } finally {
        await manager.dispose()
        await rm(dir, { recursive: true, force: true })
      }
    },
  )
})

describe('Bot cross-agent model fallback guard (#5092)', () => {
  it('guards bot.model fallback on cross-agent project, remote, workspace, and chat starts', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-model-guard-'))
    const userDataDir = path.join(dir, 'user-data')
    const homeDir = path.join(dir, 'home')
    await mkdir(userDataDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })

    const sessions = makeFakeSessionBridge()
    const remoteCalls: BotRemoteCall[] = []
    let remoteSeq = 1
    const manager = new BotManager({
      userDataPath: userDataDir,
      platform: 'darwin',
      homeDir,
      hostName: () => 'My Mac',
      settings: () => makeHostSettings({ bots: { maxConcurrent: 20, allowAgentHandoff: true } }),
      sessions: sessions.bridge,
      agents: () => [
        fakeAgent('claude-code', 'Claude Code', true),
        fakeAgent('codex', 'Codex', true),
      ],
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 0 }],
      remote: async (call) => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'host-linux',
                name: 'Linux Box',
                platform: 'linux',
                online: true,
                self: false,
                projects: [{ path: '/srv/api', name: 'api' }],
                agents: [
                  { id: 'claude-code', name: 'Claude Code', ready: true, mcp: true },
                  { id: 'codex', name: 'Codex', ready: true, mcp: true },
                ],
                load: { cpuPct: null, memPct: null, workingSessions: 0 },
              },
            ] satisfies BotHostTarget[],
          }
        }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: `remote-work-${remoteSeq++}`, branch: 'feat/r' } }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: () => {},
    })
    try {
      await manager.load()
      const bot = await manager.create({
        name: 'ClaudeBot',
        handle: 'claudebot',
        agentId: 'claude-code',
        model: 'claude-opus-4-6',
        effort: 'high',
        grants: [
          { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' },
          { kind: 'project', hostId: 'host-linux', path: '/srv/api', level: 'commands' },
        ],
      })

      // 1. Project-bound cross-agent dispatch with omitted model/effort does not leak bot.model/bot.effort.
      const crossProject = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Cross-agent project',
        prompt: 'Inspect project with Codex',
        agentId: 'codex',
      })
      expect(crossProject.agentId).toBe('codex')
      expect(crossProject.model).toBeNull()
      expect(crossProject.effort).toBeUndefined()
      const crossProjectCall = vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]
      expect(crossProjectCall).toMatchObject({ agentId: 'codex', model: null })
      expect(crossProjectCall?.effort).toBeUndefined()

      // 2. Remote project-bound cross-agent dispatch also guards bot.model/bot.effort.
      const crossRemote = await manager.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/api',
        title: 'Cross-agent remote',
        prompt: 'Inspect remote repo with Codex',
        agentId: 'codex',
      })
      expect(crossRemote.agentId).toBe('codex')
      expect(crossRemote.model).toBeNull()
      expect(crossRemote.effort).toBeUndefined()
      const crossRemoteCall = remoteCalls.find(
        (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
          c.kind === 'dispatch_session' && c.title === 'Cross-agent remote',
      )
      expect(crossRemoteCall).toMatchObject({ agentId: 'codex', model: null })
      expect(crossRemoteCall?.effort).toBeUndefined()

      // 3. Project-bound cross-agent dispatch honors explicit model and effort.
      const crossProjectExplicit = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Cross-agent explicit',
        prompt: 'Inspect with explicit model',
        agentId: 'codex',
        model: '  gpt-5.4  ',
        effort: 'xhigh',
      })
      expect(crossProjectExplicit.model).toBe('gpt-5.4')
      expect(crossProjectExplicit.effort).toBe('xhigh')
      expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: 'xhigh',
      })

      // 4. Project-bound same-agent dispatch preserves bot.model/bot.effort when omitted,
      //    and respects explicit null or blank string without falling back.
      const sameProject = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Same-agent default',
        prompt: 'Inspect with default agent',
      })
      expect(sameProject.agentId).toBe('claude-code')
      expect(sameProject.model).toBe('claude-opus-4-6')
      expect(sameProject.effort).toBe('high')
      expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
        agentId: 'claude-code',
        model: 'claude-opus-4-6',
        effort: 'high',
      })

      const sameProjectNull = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Same-agent explicit null',
        prompt: 'Use harness default model',
        agentId: 'claude-code',
        model: null,
        effort: null,
      })
      expect(sameProjectNull.model).toBeNull()
      expect(sameProjectNull.effort).toBeUndefined()
      expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
        agentId: 'claude-code',
        model: null,
      })

      const sameProjectBlank = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Same-agent blank model',
        prompt: 'Blank model string clears fallback',
        model: '   ',
        effort: '   ',
      })
      expect(sameProjectBlank.model).toBeNull()
      expect(sameProjectBlank.effort).toBeUndefined()
      expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
        agentId: 'claude-code',
        model: null,
      })

      // 5. Workspace cross-agent dispatch with omitted model/effort does not leak bot.model/bot.effort.
      const crossWorkspace = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        title: 'Cross-agent workspace',
        prompt: 'Work in Bot folder with Codex',
        agentId: 'codex',
      })
      expect(crossWorkspace.agentId).toBe('codex')
      expect(crossWorkspace.model).toBeNull()
      expect(crossWorkspace.effort).toBeUndefined()
      const crossWorkspaceCall = vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]
      expect(crossWorkspaceCall).toMatchObject({ agentId: 'codex', model: null })
      expect(crossWorkspaceCall?.effort).toBeUndefined()

      // 6. Workspace cross-agent dispatch honors explicit model and effort.
      const crossWorkspaceExplicit = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        title: 'Cross-agent workspace explicit',
        prompt: 'Work in Bot folder with explicit Codex model',
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: 'medium',
      })
      expect(crossWorkspaceExplicit.model).toBe('gpt-5.4')
      expect(crossWorkspaceExplicit.effort).toBe('medium')
      expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: 'medium',
      })

      // 7. Workspace same-agent dispatch preserves bot.model/bot.effort when omitted, and
      //    normalizes explicit null/blank string to null.
      const sameWorkspace = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        title: 'Same-agent workspace',
        prompt: 'Work in Bot folder with default agent',
      })
      expect(sameWorkspace.agentId).toBe('claude-code')
      expect(sameWorkspace.model).toBe('claude-opus-4-6')
      expect(sameWorkspace.effort).toBe('high')
      expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
        agentId: 'claude-code',
        model: 'claude-opus-4-6',
        effort: 'high',
      })

      const sameWorkspaceBlank = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        title: 'Same-agent workspace blank',
        prompt: 'Blank model clears fallback',
        model: '  ',
      })
      expect(sameWorkspaceBlank.model).toBeNull()
      expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
        agentId: 'claude-code',
        model: null,
      })

      // 8. Main/extra chat start via chatStartBot guards cross-agent fallback and normalizes blank strings.
      await manager.sendMain({
        botId: bot.id,
        text: 'Start main chat on Codex without explicit model',
        start: { agentId: 'codex' },
      })
      expect(
        vi.mocked(sessions.bridge.createMainSession).mock.calls.at(-1)?.[0]?.bot,
      ).toMatchObject({
        agentId: 'codex',
        model: null,
        effort: null,
      })

      const { chatId } = await manager.newChat(bot.id)
      await manager.sendChat({
        botId: bot.id,
        chatId,
        text: 'Start extra chat with blank model string',
        start: { model: '   ', effort: '   ' },
      })
      expect(
        vi.mocked(sessions.bridge.createMainSession).mock.calls.at(-1)?.[0]?.bot,
      ).toMatchObject({
        agentId: 'claude-code',
        model: null,
        effort: null,
      })
    } finally {
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('invalidates remoteTargetsCache, dirties open Bot chats, and emits bot.targetsChanged on host_renamed (#5101)', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-5101-'))
    const localSessions = makeFakeSessionBridge()
    let listTargetsCalls = 0
    let nowMs = 20_000
    let remoteMode: 'fast' | 'hang' = 'fast'
    let remoteHostName = 'mac'
    const localEvents: HostEvent[] = []
    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'MacBook',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: localSessions.bridge,
      remote: async (call) => {
        if (call.kind === 'list_targets') {
          listTargetsCalls += 1
          if (remoteMode === 'hang') {
            return new Promise<BotRemoteAnswer>(() => {})
          }
          return {
            ok: true,
            data: [
              {
                hostId: 'remote-1',
                name: remoteHostName,
                platform: 'linux',
                online: true,
                self: false,
                projects: [{ path: '/srv/app', name: 'app' }],
                agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
                load: null,
              } satisfies BotHostTarget,
            ],
          }
        }
        return { ok: true, data: null }
      },
      emit: (event) => {
        localEvents.push(event)
      },
      log: () => {},
      now: () => nowMs,
      preambleRemoteTimeoutMs: 40,
    })

    try {
      const bot = await mgr.create({
        name: 'Ops Bot',
        handle: 'opsbot',
        agentId: 'claude-code',
        grants: [
          { kind: 'computer', hostId: null, level: 'write' },
          { kind: 'computer', hostId: 'remote-1', level: 'write' },
        ],
      })
      const mainSessionId = await mgr.ensureMainSession(bot.id, 'Hello')

      // 1. Warm remoteTargetsCache with the initial name `mac`.
      const initialPreamble = await mgr.mainContextPreamble(bot.id)
      expect(initialPreamble).toContain('mac')
      expect(listTargetsCalls).toBe(1)

      // Within the 30s TTL, cache is reused without hitting remote list_targets.
      nowMs += 5_000
      const cachedPreamble = await mgr.mainContextPreamble(bot.id)
      expect(cachedPreamble).toContain('mac')
      expect(listTargetsCalls).toBe(1)

      // 2. Rename the remote host to `wcc-dev` while still within the TTL.
      localEvents.length = 0
      localSessions.dirtyMainSessions.length = 0
      remoteHostName = 'wcc-dev'
      await mgr.onRemoteEvent({ kind: 'host_renamed', hostId: 'remote-1', hostName: 'wcc-dev' })

      expect(localEvents).toContainEqual({ type: 'bot.targetsChanged' })
      expect(localSessions.dirtyMainSessions).toContain(mainSessionId)

      // 3. Even if the remote probe times out right after rename, cached fallback already holds `wcc-dev`.
      remoteMode = 'hang'
      const fallbackPreamble = await mgr.mainContextPreamble(bot.id)
      expect(listTargetsCalls).toBe(2)
      expect(fallbackPreamble).toContain('wcc-dev')
      expect(fallbackPreamble).not.toContain('- mac (linux')

      // 4. When the remote probe succeeds, the invalidated cache refreshes cleanly with the new name.
      remoteMode = 'fast'
      const refreshedPreamble = await mgr.mainContextPreamble(bot.id)
      expect(listTargetsCalls).toBe(3)
      expect(refreshedPreamble).toContain('wcc-dev')
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('forwards sender portId and device on sendMain and sendChat (#5607)', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-sender-'))
    const localSessions = makeFakeSessionBridge()
    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: localSessions.bridge,
      emit: () => {},
      log: () => {},
    })
    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'Forward Bot',
        handle: 'forward-bot',
        agentId: 'claude-code',
      })
      const device: FromDevice = { id: 'win-client-1', name: 'Windows PC' }

      const mainRes = await mgr.sendMain(
        { botId: bot.id, text: 'First main prompt' },
        { portId: 'port-mac-1', device },
      )
      expect(localSessions.sent.at(-1)).toMatchObject({
        sessionId: mainRes.sessionId,
        text: 'First main prompt',
        portId: 'port-mac-1',
        device,
      })

      const { chatId } = await mgr.newChat(bot.id)
      const chatRes = await mgr.sendChat(
        { botId: bot.id, chatId, text: 'First chat prompt' },
        { portId: 'port-win-2', device },
      )
      expect(localSessions.sent.at(-1)).toMatchObject({
        sessionId: chatRes.sessionId,
        text: 'First chat prompt',
        portId: 'port-win-2',
        device,
      })
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('converges locally merged Bot delivery cards on merged_kept, reused turns, sibling merges, and pre-merge clicks (#5613)', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-delivery-sync-'))
    const localSessions = makeFakeSessionBridge()
    const removeOutcome = new Map<string, 'removed' | 'merged_kept' | 'kept' | 'gone'>()
    const mergedFlag = new Map<string, boolean>()
    const heldSessions = new Set<string>()
    const changesBySession = new Map<
      string,
      { base: string; added: number; removed: number; files: number; uncommitted: number }
    >()
    const removeCalls: Array<{ sessionId: string; why: string }> = []
    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => makeHostSettings(),
      projects: () => [
        {
          path: '/local/repo',
          name: 'repo',
          missing: false,
          lastOpenedAt: 1,
          archivedAt: null,
        },
      ],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: {
        ...localSessions.bridge,
        botWorkChange: async (sessionId) =>
          changesBySession.get(sessionId) ?? {
            base: 'main',
            added: 5,
            removed: 1,
            files: 1,
            uncommitted: 0,
          },
        isBotWorktreeMerged: async (sessionId) => mergedFlag.get(sessionId) === true,
        removeBotWorktree: async (sessionId, why) => {
          removeCalls.push({ sessionId, why })
          return removeOutcome.get(sessionId) ?? 'kept'
        },
        sessionHoldReason: (sessionId) => (heldSessions.has(sessionId) ? 'background' : null),
      },
      emit: () => {},
      log: () => {},
    })
    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'Ship Bot',
        handle: 'ship-bot',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: '/local/repo', level: 'commands' }],
      })

      // 1. Work A finishes with rule: null -> waiting delivery card.
      const workA = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/repo',
        title: 'Task A',
        prompt: 'Implement A',
      })
      await mgr.reportDelivery(workA.sessionId!, {
        summary: 'Implemented A',
        checks: [{ name: 'Tests', ok: true }],
        checksMs: 500,
        rule: null,
        steps: [],
      })
      removeOutcome.set(workA.sessionId!, 'kept')
      await mgr.onLocalSessionUpdate({
        sessionId: workA.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: 1_000,
      })
      let latestA = (await mgr.workOf(bot.id)).find((w) => w.id === workA.id)!
      expect(botDeliveryWaits(latestA.delivery)).toBe(true)
      expect(botDeliveryMerged(latestA.delivery)).toBe(false)

      // 2. Work B runs in the same project, cherry-picks A, merges to main, and reports merge: done.
      // Work A's worktree is kept due to another open session (`merged_kept`), yet Work A converges immediately!
      const workB = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/repo',
        title: 'Task B',
        prompt: 'Merge A and B',
      })
      removeOutcome.set(workA.sessionId!, 'merged_kept')
      mergedFlag.set(workA.sessionId!, true)
      removeOutcome.set(workB.sessionId!, 'removed')
      changesBySession.set(workB.sessionId!, {
        base: 'main',
        added: 0,
        removed: 0,
        files: 0,
        uncommitted: 0,
      })
      await mgr.reportDelivery(workB.sessionId!, {
        summary: 'Merged A and B',
        checks: [{ name: 'Tests', ok: true }],
        checksMs: 400,
        rule: null,
        steps: [{ kind: 'merge', state: 'done', into: 'main' }],
      })
      await vi.waitFor(async () => {
        latestA = (await mgr.workOf(bot.id)).find((w) => w.id === workA.id)!
        expect(botDeliveryMerged(latestA.delivery)).toBe(true)
      })
      expect(botDeliveryWaits(latestA.delivery)).toBe(false)
      expect(latestA.delivery?.cleanedAt).toBeUndefined()

      // 3. Reused delivered work session finishes a subsequent turn after local merge -> converges immediately.
      const workC = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/repo',
        title: 'Task C',
        prompt: 'Implement C',
      })
      await mgr.reportDelivery(workC.sessionId!, {
        summary: 'Implemented C',
        checks: [{ name: 'Tests', ok: true }],
        checksMs: 300,
        rule: null,
        steps: [],
      })
      removeOutcome.set(workC.sessionId!, 'kept')
      await mgr.onLocalSessionUpdate({
        sessionId: workC.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: 2_000,
      })
      let latestC = (await mgr.workOf(bot.id)).find((w) => w.id === workC.id)!
      expect(botDeliveryWaits(latestC.delivery)).toBe(true)

      // Follow-up reused turn completes after merging locally (status stays terminal 'delivered').
      removeOutcome.set(workC.sessionId!, 'removed')
      await mgr.onLocalSessionUpdate({
        sessionId: workC.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: 3_000,
      })
      await vi.waitFor(async () => {
        latestC = (await mgr.workOf(bot.id)).find((w) => w.id === workC.id)!
        expect(latestC.delivery?.cleanedAt).toBeDefined()
      })
      expect(botDeliveryMerged(latestC.delivery)).toBe(true)
      expect(botDeliveryWaits(latestC.delivery)).toBe(false)

      // 4. Clicking Merge on a card already merged externally in terminal converges without sending a merge prompt.
      const workD = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/repo',
        title: 'Task D',
        prompt: 'Implement D',
      })
      await mgr.reportDelivery(workD.sessionId!, {
        summary: 'Implemented D',
        checks: [{ name: 'Tests', ok: true }],
        checksMs: 300,
        rule: null,
        steps: [],
      })
      removeOutcome.set(workD.sessionId!, 'kept')
      await mgr.onLocalSessionUpdate({
        sessionId: workD.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: 4_000,
      })
      const sentBeforeMergeClick = localSessions.sent.length
      // User merged manually in terminal, then clicked Merge on the stale card while session is held.
      heldSessions.add(workD.sessionId!)
      mergedFlag.set(workD.sessionId!, true)
      const afterClick = await mgr.deliveryAction(workD.id, 'merge')
      expect(botDeliveryMerged(afterClick.delivery)).toBe(true)
      expect(botDeliveryWaits(afterClick.delivery)).toBe(false)
      expect(afterClick.delivery?.cleanedAt).toBeUndefined()
      expect(localSessions.sent.length).toBe(sentBeforeMergeClick)
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('Bot read-only mode worktree bypass and handoff full-access preservation (#5701, #5780)', () => {
  it('treats explicit mode="read-only" as non-writing without forcing worktrees or writer serialization (#5701)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-ro-mode-'))
    const userDataDir = path.join(dir, 'user-data')
    const homeDir = path.join(dir, 'home')
    const extraDir = path.join(dir, 'shared-notes')
    await mkdir(userDataDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })
    await mkdir(extraDir, { recursive: true })

    const sessions = makeFakeSessionBridge()
    const ranks = new Map<string, ModeRank | null>()
    sessions.bridge.starterRank = (sid) => ranks.get(sid) ?? null
    const remoteCalls: BotRemoteCall[] = []
    let remoteSeq = 1
    const manager = new BotManager({
      userDataPath: userDataDir,
      platform: 'darwin',
      homeDir,
      hostName: () => 'My Mac',
      settings: () => makeHostSettings({ bots: { maxConcurrent: 20, allowAgentHandoff: true } }),
      sessions: sessions.bridge,
      agents: () => [fakeAgent('codex', 'Codex', true)],
      projects: () => [
        { path: '/Users/dev/monorepo', name: 'monorepo', missing: false, lastOpenedAt: 0 },
      ],
      remote: async (call) => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'host-linux',
                name: 'Linux Box',
                platform: 'linux',
                online: true,
                self: false,
                projects: [{ path: '/srv/monorepo', name: 'monorepo' }],
                agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
                load: { cpuPct: null, memPct: null, workingSessions: 0 },
              },
            ] satisfies BotHostTarget[],
          }
        }
        if (call.kind === 'dispatch_session') {
          return {
            ok: true,
            data: {
              sessionId: `remote-work-${remoteSeq++}`,
              branch: call.worktree ? 'kettu/remote' : null,
            },
          }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: () => {},
    })
    try {
      await manager.load()
      const bot = await manager.create({
        name: 'AuditBot',
        handle: 'auditbot',
        agentId: 'codex',
        grants: [
          { kind: 'project', hostId: null, path: '/Users/dev/monorepo', level: 'full' },
          { kind: 'folder', hostId: null, path: extraDir, level: 'full' },
          { kind: 'project', hostId: 'host-linux', path: '/srv/monorepo', level: 'full' },
        ],
      })
      const mainId = await manager.ensureMainSession(bot.id)
      ranks.set(mainId, 4)

      // 1. Local project dispatch with explicit mode="read-only" narrows to level="read" and skips worktree.
      const roLocal = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/monorepo',
        title: 'Read-only audit',
        prompt: 'Audit files',
        mode: 'read-only',
        source: { kind: 'main', sessionId: mainId, hostId: null },
      })
      expect(roLocal.status).toBe('running')
      expect(roLocal.level).toBe('read')
      expect(roLocal.scope).toEqual({ level: 'read', web: true })
      expect(roLocal.worktree).toBe(false)
      expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
        level: 'read',
        mode: 'read-only',
        worktree: false,
      })

      // 2. Remote project dispatch with mode="read-only" omits permissionMode and requests worktree: false.
      const roRemote = await manager.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/monorepo',
        title: 'Remote read-only audit',
        prompt: 'Audit remote files',
        mode: 'READ_ONLY',
        source: { kind: 'main', sessionId: mainId, hostId: null },
      })
      expect(roRemote.level).toBe('read')
      expect(roRemote.worktree).toBe(false)
      const remoteRoCall = remoteCalls.find(
        (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
          c.kind === 'dispatch_session' && c.title === 'Remote read-only audit',
      )
      expect(remoteRoCall).toMatchObject({
        worktree: false,
        scope: { level: 'read', web: true },
        mode: 'READ_ONLY',
      })
      expect(remoteRoCall?.permissionMode).toBeUndefined()

      // 3. Extra folder: an active in-place writer does NOT block a concurrent mode="read-only" audit.
      const writerTask = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: extraDir,
        title: 'Write notes',
        prompt: 'Edit notes',
        source: { kind: 'main', sessionId: mainId, hostId: null },
      })
      expect(writerTask.status).toBe('running')
      expect(writerTask.inPlace).toBe(true)

      const concurrentRo = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: extraDir,
        title: 'Read notes concurrently',
        prompt: 'Inspect notes',
        mode: 'read-only',
        source: { kind: 'main', sessionId: mainId, hostId: null },
      })
      expect(concurrentRo.status).toBe('running')
      expect(concurrentRo.level).toBe('read')
      expect(concurrentRo.inPlace).toBeUndefined()
      expect(concurrentRo.waitsFor).toBeUndefined()

      // 4. Writable project dispatch (without read-only mode) still enforces mandatory worktree isolation.
      const writable = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/monorepo',
        title: 'Fix bug',
        prompt: 'Edit code',
        worktree: false,
        source: { kind: 'main', sessionId: mainId, hostId: null },
      })
      expect(writable.level).toBe('full')
      expect(writable.worktree).toBe(true)
      expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
        level: 'full',
        worktree: true,
      })
    } finally {
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves full-access on Bot-to-Bot handoff when both Bots and Agent Full access setting authorize it (#5780)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-handoff-full-'))
    const userDataDir = path.join(dir, 'user-data')
    const homeDir = path.join(dir, 'home')
    await mkdir(userDataDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })

    const sessions = makeFakeSessionBridge()
    const ranks = new Map<string, ModeRank | null>()
    sessions.bridge.starterRank = (sid) => ranks.get(sid) ?? null
    const remoteCalls: BotRemoteCall[] = []
    let remoteSeq = 1
    const manager = new BotManager({
      userDataPath: userDataDir,
      platform: 'darwin',
      homeDir,
      hostName: () => 'My Mac',
      settings: () =>
        makeHostSettings({
          startModes: { codex: 'agent-full-access' },
          bots: { maxConcurrent: 20, allowAgentHandoff: true },
        }),
      sessions: sessions.bridge,
      agents: () => [fakeAgent('codex', 'Codex', true)],
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 0 }],
      remote: async (call) => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'host-linux',
                name: 'Linux Box',
                platform: 'linux',
                online: true,
                self: false,
                projects: [{ path: '/srv/app', name: 'app' }],
                agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
                load: { cpuPct: null, memPct: null, workingSessions: 0 },
              },
            ] satisfies BotHostTarget[],
          }
        }
        if (call.kind === 'dispatch_session') {
          return {
            ok: true,
            data: { sessionId: `remote-handoff-${remoteSeq++}`, branch: 'kettu/dev' },
          }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: () => {},
    })
    try {
      await manager.load()
      const fullGrants = [
        { kind: 'computer' as const, hostId: null, level: 'full' as const },
        { kind: 'computer' as const, hostId: 'host-linux', level: 'full' as const },
      ]
      const pm = await manager.create({
        name: 'PM',
        handle: 'pm',
        agentId: 'codex',
        chatLevel: 'full',
        grants: fullGrants,
      })
      // Target Bot relies on Agent Full access start mode (chatLevel unset, main chat never opened).
      const dev = await manager.create({
        name: 'Dev',
        handle: 'dev',
        agentId: 'codex',
        grants: fullGrants,
      })
      // Narrowed target Bot explicitly sets chatLevel: 'write' and must stay capped even with startModes full-access.
      const narrow = await manager.create({
        name: 'Narrow',
        handle: 'narrow',
        agentId: 'codex',
        chatLevel: 'write',
        grants: fullGrants,
      })

      const pmMain = await manager.ensureMainSession(pm.id)
      ranks.set(pmMain, 4)

      const handed = await manager.handoff({
        botId: dev.id,
        sessionId: pmMain,
        text: 'Fix build and commit in worktree',
        title: 'Fix build',
      })
      const devWsWork = (await manager.workOf(dev.id)).find((r) => r.id === handed.requestId)
      expect(devWsWork).toMatchObject({ workspace: true, level: 'full' })

      // Local project work dispatched from Dev's handoff workspace preserves full access.
      const localChild = await manager.dispatch({
        botId: dev.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Local handoff fix',
        prompt: 'Commit fix locally',
        parentSessionId: handed.botSessionId!,
      })
      expect(localChild.level).toBe('full')
      expect(vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
        level: 'full',
        bot: expect.objectContaining({ sourceKind: 'handoff' }),
      })

      // Remote project work dispatched from Dev's handoff workspace forwards permissionMode: 'full-access'.
      const remoteChild = await manager.dispatch({
        botId: dev.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/app',
        title: 'Remote handoff fix',
        prompt: 'Commit fix remotely',
        parentSessionId: handed.botSessionId!,
      })
      expect(remoteChild.level).toBe('full')
      expect(
        remoteCalls.find(
          (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
            c.kind === 'dispatch_session' && c.title === 'Remote handoff fix',
        ),
      ).toMatchObject({
        permissionMode: 'full-access',
        bot: expect.objectContaining({ sourceKind: 'handoff' }),
      })

      // Explicit chatLevel: 'write' on target Bot still caps handoff to 'write' (never escalates).
      const capped = await manager.handoff({
        botId: narrow.id,
        sessionId: pmMain,
        text: 'Edit docs only',
      })
      const narrowWork = (await manager.workOf(narrow.id)).find((r) => r.id === capped.requestId)
      expect(narrowWork).toMatchObject({ workspace: true, level: 'write' })
    } finally {
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps cached paired hosts as stale on bridge discovery timeout and recovers without losing writer-queue work (#5862)', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-5862-'))
    const localSessions = makeFakeSessionBridge()
    let nowMs = 50_000
    let listTargetsMode: 'ok' | 'timeout' | 'empty' = 'ok'
    let dispatchMode: 'ok' | 'offline' = 'ok'
    let listTargetsCalls = 0
    let remoteSeq = 1
    const remoteTargets: BotHostTarget[] = [
      {
        hostId: 'remote-linux',
        name: 'Office Linux',
        platform: 'linux',
        online: true,
        self: false,
        projects: [{ path: '/srv/api', name: 'api' }],
        agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
        load: { cpuPct: null, memPct: null, workingSessions: 2 },
      },
    ]

    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'MacBook',
      settings: () => makeHostSettings({ bots: { maxConcurrent: 4, allowAgentHandoff: false } }),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: localSessions.bridge,
      remote: async (call) => {
        if (call.kind === 'list_targets') {
          listTargetsCalls += 1
          if (listTargetsMode === 'timeout') {
            return {
              ok: false,
              code: 'offline',
              message: 'Remote Bot bridge timed out after 10000 ms (list_targets).',
            }
          }
          if (listTargetsMode === 'empty') {
            return { ok: true, data: [] }
          }
          return { ok: true, data: remoteTargets }
        }
        if (call.kind === 'dispatch_session') {
          if (dispatchMode === 'offline') {
            return { ok: false, code: 'offline', message: 'Host remote-linux is offline.' }
          }
          return { ok: true, data: { sessionId: `remote-sess-${remoteSeq++}`, branch: null } }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: () => {},
      now: () => nowMs,
    })

    try {
      const bot = await mgr.create({
        name: 'Ops Bot',
        handle: 'ops',
        agentId: 'claude-code',
        grants: [
          { kind: 'computer', hostId: null, level: 'commands' },
          { kind: 'computer', hostId: 'remote-linux', level: 'commands' },
          { kind: 'folder', hostId: 'remote-linux', path: '/data/notes', level: 'write' },
        ],
      })

      // 1. Initial discovery warms remoteTargetsCache with the paired remote host.
      const initial = await mgr.listTargets()
      expect(initial.find((t) => t.hostId === 'remote-linux')).toMatchObject({
        hostId: 'remote-linux',
        name: 'Office Linux',
        online: true,
        projects: [{ path: '/srv/api', name: 'api' }],
        load: { workingSessions: 2 },
      })

      // 2. When bridge list_targets times out (ok: false), keep cached paired hosts as stale
      //    with their projects and cleared load, and do NOT mark the cache fresh.
      listTargetsMode = 'timeout'
      const degraded = await mgr.listTargets()
      expect(degraded.find((t) => t.hostId === 'remote-linux')).toMatchObject({
        hostId: 'remote-linux',
        name: 'Office Linux',
        online: true,
        stale: true,
        projects: [{ path: '/srv/api', name: 'api' }],
        load: null,
      })

      // Bot-filtered discovery also retains the paired host instead of erasing it.
      const degradedForBot = await mgr.listTargetsForBot(bot.id)
      expect(degradedForBot.authorized.find((t) => t.hostId === 'remote-linux')).toMatchObject({
        hostId: 'remote-linux',
        online: true,
        stale: true,
        projects: [{ path: '/srv/api', name: 'api' }],
      })

      // Because timeout cleared cache freshness, an allowCached call still probes and recovers.
      listTargetsMode = 'ok'
      const callsBeforeRecovery = listTargetsCalls
      nowMs += 1_000
      const recovered = await mgr.listTargetsForBot(bot.id, undefined, { allowCached: true })
      expect(listTargetsCalls).toBe(callsBeforeRecovery + 1)
      expect(recovered.authorized.find((t) => t.hostId === 'remote-linux')).toMatchObject({
        hostId: 'remote-linux',
        online: true,
        projects: [{ path: '/srv/api', name: 'api' }],
      })

      // 3. Writer-queue wait finishing during a transient bridge timeout must NOT fail the queued
      //    work as "not a paired host".
      const writer1 = await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'remote-linux',
        projectPath: '/data/notes',
        title: 'Writer 1',
        prompt: 'First edit',
      })
      expect(writer1.status).toBe('running')
      expect(writer1.inPlace).toBe(true)

      const writer2 = await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'remote-linux',
        projectPath: '/data/notes',
        title: 'Writer 2',
        prompt: 'Second edit',
      })
      expect(writer2.status).toBe('queued')
      expect(writer2.waitsFor).toBe(writer1.id)

      // Trigger bridge discovery timeout right as Writer 1 completes and drainQueueOnce runs.
      listTargetsMode = 'timeout'
      dispatchMode = 'ok'
      await mgr.onRemoteEvent({
        kind: 'session_update',
        hostId: 'remote-linux',
        sessionId: writer1.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: nowMs + 100,
        lastTurnReason: 'end_turn',
      })

      await vi.waitFor(async () => {
        const current = (await mgr.workOf(bot.id)).find((r) => r.id === writer2.id)
        expect(current?.status).toBe('running')
      })
      const startedWriter2 = (await mgr.workOf(bot.id)).find((r) => r.id === writer2.id)
      expect(startedWriter2?.status).toBe('running')
      expect(startedWriter2?.error).toBeNull()

      // 4. If Writer 3 queues behind Writer 2 and both discovery and dispatch report offline,
      //    Writer 3 transitions cleanly to waiting_host instead of failing as unpaired.
      listTargetsMode = 'ok'
      const writer3 = await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'remote-linux',
        projectPath: '/data/notes',
        title: 'Writer 3',
        prompt: 'Third edit',
      })
      expect(writer3.status).toBe('queued')
      expect(writer3.waitsFor).toBe(writer2.id)

      listTargetsMode = 'timeout'
      dispatchMode = 'offline'
      await mgr.onRemoteEvent({
        kind: 'session_update',
        hostId: 'remote-linux',
        sessionId: startedWriter2!.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: nowMs + 200,
        lastTurnReason: 'end_turn',
      })

      await vi.waitFor(async () => {
        const current = (await mgr.workOf(bot.id)).find((r) => r.id === writer3.id)
        expect(current?.status).toBe('waiting_host')
      })

      // 5. A successful empty response ({ ok: true, data: [] }) still clears unpaired hosts.
      listTargetsMode = 'empty'
      const unpaired = await mgr.listTargets()
      expect(unpaired).toHaveLength(1)
      expect(unpaired[0]?.self).toBe(true)

      // 6. After a restart (cold remoteTargetsCache), a transient bridge discovery timeout while
      //    a waiting_host request wakes up keeps it waiting_host instead of failing as unpaired.
      await mgr.dispose()
      listTargetsMode = 'timeout'
      dispatchMode = 'ok'
      const reloaded = new BotManager({
        userDataPath: tmp,
        platform: 'darwin',
        hostName: () => 'MacBook',
        settings: () => makeHostSettings({ bots: { maxConcurrent: 4, allowAgentHandoff: false } }),
        projects: () => [
          { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
        ],
        agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
        sessions: localSessions.bridge,
        remote: async (call) => {
          if (call.kind === 'list_targets') {
            if (listTargetsMode === 'timeout') {
              return {
                ok: false,
                code: 'offline',
                message: 'Remote Bot bridge timed out after 10000 ms (list_targets).',
              }
            }
            return { ok: true, data: remoteTargets }
          }
          if (call.kind === 'dispatch_session') {
            return { ok: true, data: { sessionId: `remote-sess-${remoteSeq++}`, branch: null } }
          }
          return { ok: true, data: null }
        },
        emit: () => {},
        log: () => {},
        now: () => nowMs + 500,
      })
      try {
        await reloaded.onRemoteEvent({
          kind: 'host_online',
          hostId: 'remote-linux',
          hostName: 'Office Linux',
        })
        const stillWaiting = (await reloaded.workOf(bot.id)).find((r) => r.id === writer3.id)
        expect(stillWaiting?.status).toBe('waiting_host')
        expect(stillWaiting?.error).toBeNull()

        // Once discovery recovers, the waiting_host request launches cleanly.
        listTargetsMode = 'ok'
        await reloaded.onRemoteEvent({
          kind: 'host_online',
          hostId: 'remote-linux',
          hostName: 'Office Linux',
        })
        const launchedAfterRecovery = (await reloaded.workOf(bot.id)).find(
          (r) => r.id === writer3.id,
        )
        expect(launchedAfterRecovery?.status).toBe('running')
      } finally {
        await reloaded.dispose()
      }
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('forwards now=true and surfaces ToolDelivery in handoffFollowUp via sendFromTool (#6061)', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-6061-'))
    const localSessions = makeFakeSessionBridge()
    const sendFromTool = vi.fn(
      async (
        _sessionId: string,
        _text: string,
        _from: unknown,
        now: boolean,
      ): Promise<{ delivered: 'sent' | 'queued' | 'steered' | 'interrupted'; reason?: string }> =>
        now ? { delivered: 'interrupted' } : { delivered: 'steered' },
    )
    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'MacBook',
      settings: () => makeHostSettings({ bots: { maxConcurrent: 4, allowAgentHandoff: true } }),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 }],
      agents: () => [fakeAgent('omp', 'OMP', true)],
      sessions: { ...localSessions.bridge, sendFromTool },
      emit: () => {},
      log: () => {},
      now: () => 100_000,
    })
    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'Debugger',
        handle: 'debugger',
        agentId: 'omp',
        grants: [{ kind: 'computer', hostId: null, level: 'full' }],
      })
      const handed = await mgr.handoff({
        botId: bot.id,
        sessionId: 'orch-1',
        text: 'Debug the browser issue',
      })
      const workSessionId = handed.botSessionId!

      const urgent = await mgr.handoffFollowUp('orch-1', workSessionId, 'Stop and deliver', true)
      expect(urgent).toEqual({ delivered: 'interrupted' })
      expect(sendFromTool).toHaveBeenCalledWith(
        workSessionId,
        'Stop and deliver',
        expect.objectContaining({ sessionId: 'orch-1', report: false }),
        true,
      )

      sendFromTool.mockResolvedValueOnce({ delivered: 'queued', reason: 'its turn was ending' })
      const queued = await mgr.handoffFollowUp('orch-1', workSessionId, 'Wrap up', true)
      expect(queued).toEqual({ delivered: 'queued', reason: 'its turn was ending' })

      const normal = await mgr.handoffFollowUp('orch-1', workSessionId, 'Also check logs', false)
      expect(normal).toEqual({ delivered: 'steered' })
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('coalesces concurrent list_targets probes across different timeouts and honors allowCached TTL + invalidation (#6540)', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-targets-cache-'))
    const localSessions = makeFakeSessionBridge()
    let nowMs = 50_000
    let remoteCalls = 0
    let resolveSlowProbe: ((answer: { ok: true; data: BotHostTarget[] }) => void) | null = null
    let remoteMode: 'slow' | 'fast' = 'slow'
    let remoteName = 'Build Linux'

    const makeRemoteTarget = (): BotHostTarget => ({
      hostId: 'remote-1',
      name: remoteName,
      platform: 'linux',
      online: true,
      self: false,
      projects: [{ path: '/srv/app', name: 'app' }],
      agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
      load: { cpuPct: 12, memPct: 40, workingSessions: 1 },
    })

    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'MacBook',
      settings: () => makeHostSettings({ bots: { maxConcurrent: 4, allowAgentHandoff: false } }),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: localSessions.bridge,
      remote: async (call) => {
        if (call.kind === 'list_targets') {
          remoteCalls += 1
          if (remoteMode === 'slow') {
            return await new Promise<{ ok: true; data: BotHostTarget[] }>((resolve) => {
              resolveSlowProbe = resolve
            })
          }
          return { ok: true, data: [makeRemoteTarget()] }
        }
        return { ok: false, code: 'failed', message: 'unexpected' }
      },
      emit: () => {},
      log: () => {},
      now: () => nowMs,
    })

    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'Cache Bot',
        handle: 'cachebot',
        agentId: 'claude-code',
        grants: [
          { kind: 'computer', hostId: null, level: 'write' },
          { kind: 'computer', hostId: 'remote-1', level: 'write' },
        ],
      })

      // 1. Concurrent callers with different remoteTimeoutMs coalesce onto ONE callRemote RPC.
      //    The fast-timeout caller returns fallback without cancelling the slower waiter.
      const waiterNoTimeout = mgr.listTargets(undefined, undefined, { allowCached: true })
      const waiterFastTimeout = mgr.listTargetsForBot(bot.id, undefined, {
        allowCached: true,
        remoteTimeoutMs: 25,
      })
      await vi.waitFor(() => expect(remoteCalls).toBe(1))
      const timedOut = await waiterFastTimeout
      expect(timedOut.authorized.some((t) => t.hostId === 'remote-1')).toBe(false)

      // Resolving the single shared remote probe delivers the full target list to waiterNoTimeout.
      resolveSlowProbe!({ ok: true, data: [makeRemoteTarget()] })
      const resolved = await waiterNoTimeout
      expect(resolved.find((t) => t.hostId === 'remote-1')?.name).toBe('Build Linux')
      expect(remoteCalls).toBe(1)

      // 2. Within REMOTE_TARGETS_TTL_MS (30s), allowCached: true returns cached targets with 0 RPCs.
      remoteMode = 'fast'
      nowMs += 10_000
      const cached = await mgr.listTargets(undefined, undefined, { allowCached: true })
      expect(remoteCalls).toBe(1)
      expect(cached.find((t) => t.hostId === 'remote-1')?.name).toBe('Build Linux')

      // 3. Explicit force (allowCached: false) bypasses the warm cache and probes fresh.
      remoteName = 'Build Linux v2'
      const forced = await mgr.listTargets(undefined, undefined, { allowCached: false })
      expect(remoteCalls).toBe(2)
      expect(forced.find((t) => t.hostId === 'remote-1')?.name).toBe('Build Linux v2')

      // 4. onRemoteEvent invalidates cache even within 30s TTL.
      remoteName = 'Build Linux v3'
      await mgr.onRemoteEvent({ kind: 'host_renamed', hostId: 'remote-1', hostName: remoteName })
      nowMs += 1_000
      const afterRename = await mgr.listTargets(undefined, undefined, { allowCached: true })
      expect(remoteCalls).toBe(3)
      expect(afterRename.find((t) => t.hostId === 'remote-1')?.name).toBe('Build Linux v3')

      // 5. After TTL expires (> 30s), allowCached: true refreshes automatically.
      nowMs += 31_000
      await mgr.listTargets(undefined, undefined, { allowCached: true })
      expect(remoteCalls).toBe(4)
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('Bot worktree workContext ROLE.md isolation (#6363)', () => {
  it('keeps full ROLE.md in mainContextPreamble while stripping coordinator/dispatch ROLE.md from local and remote worktree contexts', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-6363-'))
    const sessions = makeFakeSessionBridge()
    const remoteCalls: BotRemoteCall[] = []
    let remoteSeq = 1

    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => makeHostSettings(),
      projects: () => [
        { path: '/local/java-app', name: 'java-app', missing: false, lastOpenedAt: 0 },
      ],
      agents: () => [fakeAgent('codex', 'Codex', true)],
      sessions: sessions.bridge,
      remote: async (call) => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'host-win',
                name: 'Windows Box',
                platform: 'win32',
                online: true,
                self: false,
                projects: [{ path: 'C:/work/java-app', name: 'java-app' }],
                agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
                load: { cpuPct: null, memPct: null, workingSessions: 0 },
              },
            ] satisfies BotHostTarget[],
          }
        }
        if (call.kind === 'dispatch_session') {
          return {
            ok: true,
            data: { sessionId: `remote-work-${remoteSeq++}`, branch: 'kettu/remote-check' },
          }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: () => {},
    })

    try {
      await mgr.load()
      const coordinatorRole =
        '你只负责统筹调度和结果验证。收到新会话先读 `rules/triage.md`，再把具体任务分派给工作会话执行。'
      const bot = await mgr.create({
        name: 'Triage Bot',
        handle: 'triage-bot',
        agentId: 'codex',
        roleMarkdown: coordinatorRole,
        grants: [
          { kind: 'project', hostId: null, path: '/local/java-app', level: 'commands' },
          { kind: 'project', hostId: 'host-win', path: 'C:/work/java-app', level: 'commands' },
        ],
      })

      // 1. Main chat still receives full ROLE.md under ## Role instructions (ROLE.md) plus guidance
      //    that work sessions do not inherit ROLE.md orchestration instructions.
      const mainPreamble = await mgr.mainContextPreamble(bot.id)
      expect(mainPreamble).toContain('## Role instructions (ROLE.md)')
      expect(mainPreamble).toContain('rules/triage.md')
      expect(mainPreamble).toContain('统筹调度')
      expect(mainPreamble).toContain('do not inherit your ROLE.md orchestration instructions')

      // Distinguish inspection scope from an explicit permission restriction (#13752).
      expect(mainPreamble).not.toContain('pass mode: "read-only" for read-only inspection tasks')
      expect(mainPreamble).toContain('Omit mode by default to inherit effective permissions')
      expect(mainPreamble).toContain('"inspect without editing" in the start_session prompt')
      expect(mainPreamble).toContain(
        'Pass mode: "read-only" only when the user explicitly requests read-only permissions or a stated policy requires isolation.',
      )

      // 2. Local writable worktree session dispatched for a prompt-level read-only inspection task
      //    must NOT inherit coordinator ROLE.md, and must tell the worker not to edit/dispatch.
      const localWorktree = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/java-app',
        title: 'Inspect Java field usages',
        prompt: '只读核对某个 Java 字段的调用位置，返回文件和行号。勿写入，勿建新任务。',
        agentId: 'codex',
      })
      expect(localWorktree.worktree).toBe(true)
      const localCtx = await mgr.workContext(bot.id, localWorktree.sessionId!)
      expect(localCtx).toBeTruthy()
      expect(localCtx).toContain('<kettu-bot-work>')
      expect(localCtx).toContain('do not triage or re-dispatch this task')
      expect(localCtx).toContain('read-only, investigative, or requires no code changes')
      expect(localCtx).not.toContain('## Role instructions (ROLE.md)')
      expect(localCtx).not.toContain('rules/triage.md')
      expect(localCtx).not.toContain('统筹调度')
      expect(localCtx).not.toContain('分派给工作会话')

      // 3. Explicit mode="read-only" skips worktree and returns null workContext.
      const localReadOnly = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/java-app',
        title: 'Read-only mode check',
        prompt: 'Inspect field usages',
        agentId: 'codex',
        mode: 'read-only',
      })
      expect(localReadOnly.worktree).toBe(false)
      expect(await mgr.workContext(bot.id, localReadOnly.sessionId!)).toBeNull()

      // 4. Remote worktree dispatch also strips coordinator ROLE.md while preserving delivery rules
      //    when a Bot adds a delivery section later.
      await mgr.update(bot.id, {
        roleMarkdown: [
          coordinatorRole,
          '',
          '## 交付规则',
          '- 改动后运行 `mvn test`，提 PR 到 `dev` 分支。',
        ].join('\n'),
      })
      const remoteWork = await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-win',
        projectPath: 'C:/work/java-app',
        title: 'Remote Java fix',
        prompt: 'Fix null check',
        agentId: 'codex',
      })
      expect(remoteWork.worktree).toBe(true)
      const remoteDispatch = remoteCalls.find(
        (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
          c.kind === 'dispatch_session',
      )
      expect(remoteDispatch?.context).toContain('<kettu-bot-work>')
      expect(remoteDispatch?.context).toContain(
        '## Delivery & check rules (apply only when changing code)',
      )
      expect(remoteDispatch?.context).toContain('mvn test')
      expect(remoteDispatch?.context).toContain('提 PR 到 `dev` 分支')
      expect(remoteDispatch?.context).not.toContain('## Role instructions (ROLE.md)')
      expect(remoteDispatch?.context).not.toContain('rules/triage.md')
      expect(remoteDispatch?.context).not.toContain('统筹调度')
      expect(remoteDispatch?.context).not.toContain('分派给工作会话')
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('Non-Git project Bot work sessions skip worktree delivery (#6622)', () => {
  it('clears request.worktree, blocks startup-race workContext/reportDelivery, and skips cleanup for local and remote non-Git projects', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-6622-'))
    const sessions = makeFakeSessionBridge()
    const botRefs = new Map<string, { botId: string; role: 'work'; requestId: string }>()
    const worktreeStates = new Map<string, 'active' | 'removed' | 'none'>()
    const removeCalls: Array<{ sessionId: string; why: string }> = []
    const remoteCalls: BotRemoteCall[] = []
    const startupContexts: Record<string, string | null> = {}
    let seq = 1

    const mgrRef: { current: BotManager | null } = { current: null }
    sessions.bridge.botRefOf = (sid) => {
      const ref = botRefs.get(sid)
      if (!ref) return null
      return {
        ...ref,
        homeHostId: null,
        botName: 'Ops',
        botHandle: 'ops',
        sourceKind: 'main',
      }
    }
    sessions.bridge.worktreeState = (sid) => worktreeStates.get(sid) ?? null
    sessions.bridge.removeBotWorktree = vi.fn(
      async (sessionId: string, why: 'merged' | 'discarded') => {
        removeCalls.push({ sessionId, why })
        return 'gone' as const
      },
    )
    sessions.bridge.botWorkChange = vi.fn(async (sid) =>
      worktreeStates.get(sid) === 'active'
        ? { base: 'dev', added: 4, removed: 1, files: 1, uncommitted: 0 }
        : null,
    )
    sessions.bridge.createWorkSession = vi.fn(async (params) => {
      const sessionId = `work-${seq++}`
      botRefs.set(sessionId, {
        botId: params.bot.botId,
        role: 'work',
        requestId: params.bot.requestId ?? '',
      })
      const isGit = params.projectPath === '/local/git-repo'
      worktreeStates.set(sessionId, isGit ? 'active' : 'none')
      // Simulate SessionManager.startNew() reading workContext before createWorkSession returns.
      startupContexts[params.title] = await mgrRef.current!.workContext(params.bot.botId, sessionId)
      if (!isGit) {
        await expect(
          mgrRef.current!.reportDelivery(sessionId, {
            summary: 'Edited plain script',
            checks: [{ name: 'Check', ok: true }],
            checksMs: 100,
            rule: null,
            steps: [],
          }),
        ).rejects.toThrow(/does not change code in a worktree of its own/i)
      }
      return {
        sessionId,
        branch: isGit ? `kettu/work-${seq}` : null,
        worktree: isGit,
      }
    })

    let remoteSeq = 1
    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => makeHostSettings(),
      projects: () => [
        { path: '/local/plain-folder', name: 'plain-folder', missing: false, lastOpenedAt: 0 },
        { path: '/local/git-repo', name: 'git-repo', missing: false, lastOpenedAt: 0 },
      ],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      remote: async (call) => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'host-linux',
                name: 'Linux Box',
                platform: 'linux',
                online: true,
                self: false,
                projects: [
                  { path: '/remote/plain', name: 'plain' },
                  { path: '/remote/legacy-plain', name: 'legacy-plain' },
                ],
                agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
                load: { cpuPct: null, memPct: null, workingSessions: 0 },
              },
            ] satisfies BotHostTarget[],
          }
        }
        if (call.kind === 'dispatch_session') {
          const sid = `remote-work-${remoteSeq++}`
          if (call.projectPath === '/remote/plain') {
            return { ok: true, data: { sessionId: sid, branch: null, worktree: false } }
          }
          // Older remote host omitting `worktree` still clears request.worktree via branch: null.
          return { ok: true, data: { sessionId: sid, branch: null } }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: () => {},
    })
    mgrRef.current = mgr

    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'Ops',
        handle: 'ops',
        agentId: 'claude-code',
        grants: [
          { kind: 'project', hostId: null, path: '/local/plain-folder', level: 'full' },
          { kind: 'project', hostId: null, path: '/local/git-repo', level: 'full' },
          { kind: 'project', hostId: 'host-linux', path: '/remote/plain', level: 'full' },
          { kind: 'project', hostId: 'host-linux', path: '/remote/legacy-plain', level: 'full' },
        ],
      })

      // 1. Local non-Git project falls back in place without worktree delivery context or card.
      const plainWork = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/plain-folder',
        title: 'Edit plain file',
        prompt: 'Update script.sh',
      })
      expect(startupContexts['Edit plain file']).toBeNull()
      expect(plainWork.worktree).toBe(false)
      expect(plainWork.inPlace).toBe(true)
      expect(plainWork.branch).toBeNull()
      expect(await mgr.workContext(bot.id, plainWork.sessionId!)).toBeNull()
      await expect(
        mgr.reportDelivery(plainWork.sessionId!, {
          summary: 'Updated script.sh',
          checks: [],
          checksMs: null,
          rule: null,
          steps: [],
        }),
      ).rejects.toThrow(/does not change code in a worktree of its own/i)

      await mgr.onLocalSessionUpdate({
        sessionId: plainWork.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: 1_000,
      })
      const finishedPlain = (await mgr.workOf(bot.id)).find((r) => r.id === plainWork.id)!
      expect(finishedPlain.worktree).toBe(false)
      expect(finishedPlain.inPlace).toBe(true)
      expect(finishedPlain.delivery).toBeUndefined()
      expect(removeCalls).toEqual([])

      // 2. Remote non-Git projects (both explicit worktree: false and legacy branch: null) clear worktree.
      const remotePlain = await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/remote/plain',
        title: 'Remote plain edit',
        prompt: 'Edit notes',
      })
      expect(remotePlain.worktree).toBe(false)
      expect(remotePlain.inPlace).toBe(true)
      expect(remotePlain.branch).toBeNull()

      const remoteLegacyPlain = await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/remote/legacy-plain',
        title: 'Remote legacy plain edit',
        prompt: 'Edit notes',
      })
      expect(remoteLegacyPlain.worktree).toBe(false)
      expect(remoteLegacyPlain.inPlace).toBe(true)
      expect(remoteLegacyPlain.branch).toBeNull()

      await mgr.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-linux',
        sessionId: remotePlain.sessionId!,
        status: 'ready',
        permissionCount: 0,
        deliveryAt: 2_000,
      })
      expect(remoteCalls.some((c) => c.kind === 'work_delivery')).toBe(false)

      // 3. Normal Git project still creates worktree, gets startup workContext, and records delivery.
      const gitWork = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/git-repo',
        title: 'Fix git repo bug',
        prompt: 'Fix parser',
      })
      expect(startupContexts['Fix git repo bug']).toContain('<kettu-bot-work>')
      expect(startupContexts['Fix git repo bug']).toContain('report_delivery')
      expect(gitWork.worktree).toBe(true)
      expect(gitWork.inPlace).toBeUndefined()
      expect(gitWork.branch).toMatch(/^kettu\/work-/)
      await mgr.reportDelivery(gitWork.sessionId!, {
        summary: 'Fixed parser',
        checks: [{ name: 'Tests', ok: true }],
        checksMs: 250,
        rule: null,
        steps: [],
      })
      const gitAfter = (await mgr.workOf(bot.id)).find((r) => r.id === gitWork.id)!
      expect(gitAfter.delivery).toMatchObject({ summary: 'Fixed parser', base: 'dev', files: 1 })
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('normalizes legacy persisted non-Git delivery requests, blocks merge/push_pr/discard actions, and never marks them cleaned', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-6622-legacy-'))
    const sessions = makeFakeSessionBridge()
    const removeCalls: Array<{ sessionId: string; why: string }> = []
    sessions.bridge.worktreeState = (sid) =>
      sid === 'legacy-sess-inplace' || sid === 'legacy-sess-no-wt' ? 'none' : null
    sessions.bridge.removeBotWorktree = vi.fn(
      async (sessionId: string, why: 'merged' | 'discarded') => {
        removeCalls.push({ sessionId, why })
        return 'gone' as const
      },
    )

    const setup = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => makeHostSettings(),
      projects: () => [
        { path: '/local/plain-folder', name: 'plain-folder', missing: false, lastOpenedAt: 0 },
      ],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
    })
    let botId: string
    try {
      await setup.load()
      const bot = await setup.create({
        name: 'Ops',
        handle: 'ops',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: '/local/plain-folder', level: 'full' }],
      })
      botId = bot.id
    } finally {
      await setup.dispose()
    }

    const legacyDelivery = {
      summary: 'Edited plain script',
      checks: [{ name: 'Check', ok: true }],
      checksMs: 100,
      rule: null,
      steps: [],
      base: null,
      added: null,
      removed: null,
      files: null,
      reportedAt: 500,
    }
    const baseReq = {
      botId,
      title: 'Legacy plain task',
      prompt: 'Edit plain file',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'Local Mac',
      targetPlatform: 'darwin',
      projectPath: '/local/plain-folder',
      projectName: 'plain-folder',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'commands', web: true },
      level: 'full',
      worktree: true,
      branch: null,
      status: 'delivered',
      summary: 'Done',
      error: null,
      dedupKey: null,
      createdAt: 400,
      updatedAt: 500,
      startedAt: 410,
      endedAt: 550,
      archivedAt: null,
      delivery: legacyDelivery,
    }
    await mkdir(path.join(tmp, 'state'), { recursive: true })
    await writeFile(
      path.join(tmp, 'state', 'bots-requests.json'),
      JSON.stringify({
        version: 1,
        requests: [
          { ...baseReq, id: 'req-legacy-inplace', sessionId: 'legacy-sess-inplace', inPlace: true },
          { ...baseReq, id: 'req-legacy-no-wt', sessionId: 'legacy-sess-no-wt' },
        ],
      }),
      'utf8',
    )

    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => makeHostSettings(),
      projects: () => [
        { path: '/local/plain-folder', name: 'plain-folder', missing: false, lastOpenedAt: 0 },
      ],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
    })
    try {
      await mgr.load()
      const requests = await mgr.workOf(botId)
      const inPlaceReq = requests.find((r) => r.id === 'req-legacy-inplace')!
      const noWtReq = requests.find((r) => r.id === 'req-legacy-no-wt')!
      // Storage normalizes inPlace: true requests back to worktree: false on load.
      expect(inPlaceReq.worktree).toBe(false)
      expect(inPlaceReq.inPlace).toBe(true)

      for (const req of [inPlaceReq, noWtReq]) {
        for (const action of ['merge', 'push_pr', 'discard'] as const) {
          await expect(mgr.deliveryAction(req.id, action)).rejects.toThrow(
            /does not change code in a worktree of its own/i,
          )
        }
      }
      expect(sessions.sent).toEqual([])
      expect(removeCalls).toEqual([])

      // A follow-up turn completion on either legacy request must NOT invoke cleanup or set cleanedAt.
      await mgr.onLocalSessionUpdate({
        sessionId: 'legacy-sess-inplace',
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: 2_000,
      })
      await mgr.onLocalSessionUpdate({
        sessionId: 'legacy-sess-no-wt',
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: 2_000,
      })
      const reloaded = await mgr.workOf(botId)
      expect(
        reloaded.find((r) => r.id === 'req-legacy-inplace')?.delivery?.cleanedAt,
      ).toBeUndefined()
      expect(reloaded.find((r) => r.id === 'req-legacy-no-wt')?.delivery?.cleanedAt).toBeUndefined()
      expect(removeCalls).toEqual([])
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('Concurrent handoff_to_bot scope and lifecycle race (#6783)', () => {
  it('preserves full level, scope, and handoff tracking across concurrent handoff_to_bot calls and view reconciliation', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-6783-'))
    const ranks = new Map<string, ModeRank>()
    const localSessions = makeFakeSessionBridge()
    let nowMs = 1_765_000_000_000
    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () =>
        makeHostSettings({
          agents: { pi: { permissionModes: true } },
          startModes: { pi: 'full-access' },
          bots: { maxConcurrent: 6, allowAgentHandoff: true },
        }),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('pi', 'Pi', true)],
      sessions: {
        ...localSessions.bridge,
        starterRank: (sessionId) => ranks.get(sessionId) ?? null,
      },
      emit: () => {},
      log: () => {},
      now: () => (nowMs += 1),
    })

    try {
      await mgr.load()
      const fullGrants = [{ kind: 'computer' as const, hostId: null, level: 'full' as const }]
      const coordinator = await mgr.create({
        name: 'Coordinator',
        handle: 'coordinator',
        agentId: 'pi',
        grants: fullGrants,
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
      })
      const reviewer = await mgr.create({
        name: 'Reviewer',
        handle: 'reviewer',
        agentId: 'pi',
        grants: fullGrants,
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
      })
      const coordinatorMain = await mgr.ensureMainSession(coordinator.id)
      ranks.set(coordinatorMain, 4)

      // Wire BotTools the same way host.ts does: findByHandle resolves via manager.get(found.id),
      // which invokes reconcileLocalActiveWork while sibling handoff_to_bot calls are starting.
      const tools = new BotTools({
        list: () => mgr.list(),
        get: (id) => mgr.get(id),
        findByHandle: async (handle) => {
          const found = mgr.findByHandle(handle)
          return found ? mgr.get(found.id) : null
        },
        create: (d) => mgr.create(d),
        update: (id, c) => mgr.update(id, c),
        delete: (id) => mgr.delete(id),
        workOf: (id) => mgr.workOf(id),
        handoff: (p) => mgr.handoff(p),
        canSeeBot: (sid, botId) => mgr.canSeeBot(sid, botId),
        countSessions: (id) => mgr.countSessions(id),
        allowAgentHandoff: () => true,
        botIdOfSession: (sid) => mgr.botIdOfMainSession(sid),
        sessionAgent: () => 'pi',
        agents: () => [fakeAgent('pi', 'Pi', true)],
        ask: () => {
          throw new Error('unexpected ask')
        },
        settle: () => {},
      })

      // 1. Deterministic race: pause the first handoff's persistHandoffs window while sibling
      //    handoff_to_bot calls and view reads invoke reconcileLocalActiveWork.
      const origSaveHandoffs = BotStorage.prototype.saveHandoffs
      let releaseFirstSave!: () => void
      let firstSaveEntered!: () => void
      const firstSaveReady = new Promise<void>((resolve) => {
        firstSaveEntered = resolve
      })
      const firstSaveGate = new Promise<void>((resolve) => {
        releaseFirstSave = resolve
      })
      let saveCalls = 0
      const saveSpy = vi
        .spyOn(BotStorage.prototype, 'saveHandoffs')
        .mockImplementation(async function (this: BotStorage, ...args) {
          saveCalls++
          if (saveCalls === 1) {
            firstSaveEntered()
            await firstSaveGate
          }
          return origSaveHandoffs.apply(this, args)
        })

      try {
        const caller = { sessionId: coordinatorMain, project: '/Users/dev/app' }
        const firstCall = tools.call(caller, HANDOFF_TO_BOT, {
          bot: '@reviewer',
          title: 'Concurrent job 1',
          text: 'Inspect module A',
        })
        await firstSaveReady

        // Sibling calls arrive while job 1 is mid-startup inside handoffToWork.
        const siblingCalls = [2, 3, 4].map((idx) =>
          tools.call(caller, HANDOFF_TO_BOT, {
            bot: '@reviewer',
            title: `Concurrent job ${idx}`,
            text: `Inspect module ${idx}`,
          }),
        )
        // Also exercise bots.get(), bots.list(), and bots.workOf() concurrently during startup.
        const concurrentViews = Promise.all([
          mgr.get(reviewer.id),
          mgr.list(),
          mgr.workOf(reviewer.id),
        ])
        // Let sibling resolveBot -> get -> reconcileLocalActiveWork run before unblocking job 1.
        await new Promise((r) => setTimeout(r, 15))
        releaseFirstSave()

        const [firstRes, ...restRes] = await Promise.all([firstCall, ...siblingCalls])
        await concurrentViews

        for (const res of [firstRes, ...restRes]) {
          expect(res.isError).toBeUndefined()
        }
      } finally {
        saveSpy.mockRestore()
      }

      const workCalls = vi.mocked(localSessions.bridge.createWorkSession).mock.calls
      expect(workCalls).toHaveLength(4)
      for (const [params] of workCalls) {
        expect(params.level).toBe('full')
        expect(params.bot.sourceKind).toBe('handoff')
      }

      const requests = await mgr.workOf(reviewer.id)
      expect(requests).toHaveLength(4)
      for (const req of requests) {
        expect(req.level).toBe('full')
        expect(req.scope).toEqual({ level: 'commands', web: true })
        expect(req.handoffChain).toEqual([coordinator.id, reviewer.id])
        expect(req.status).toBe('running')
      }

      // What is saved matches full level and commands scope for every job.
      const persistedRequests = await new BotStorage(tmp, () => {}).loadRequests()
      expect(persistedRequests).toHaveLength(4)
      for (const persisted of persistedRequests) {
        expect(persisted.level).toBe('full')
        expect(persisted.scope).toEqual({ level: 'commands', web: true })
      }

      // No spurious premature failure report or failed handoff entry update occurred.
      expect(localSessions.reports).toEqual([])
      expect(localSessions.handoffs.filter((h) => h.status === 'failed')).toEqual([])

      // Every handoff remains live and reports back cleanly once its work finishes.
      const reviewerView = await mgr.get(reviewer.id)
      expect(reviewerView.handoffs?.filter((h) => h.status === 'running')).toHaveLength(4)
      for (const req of requests) {
        await mgr.onLocalSessionUpdate({
          sessionId: req.sessionId!,
          status: 'ready',
          permissionCount: 0,
          lastTurnEndedAt: (nowMs += 10),
        })
      }
      expect(localSessions.reports).toHaveLength(4)
      for (const report of localSessions.reports) {
        expect(report.sessionId).toBe(coordinatorMain)
        expect(report.from.handoff?.status).toBe('completed')
      }

      // 2. Concurrent cold load() calls coalesce cleanly and never wipe an in-flight handoff,
      //    while a genuinely orphaned waiting_requests handoff (not starting) is still reconciled.
      await mgr.dispose()
      await writeFile(
        path.join(tmp, 'state', 'bots-handoffs.json'),
        JSON.stringify({
          version: 1,
          handoffs: [
            {
              id: 'ho_orphan_6783',
              botId: reviewer.id,
              sourceSessionId: coordinatorMain,
              entryId: 'entry-orphan-6783',
              prompt: 'Orphaned work',
              phase: 'waiting_requests',
              requestIds: [],
              callerLevel: 'full',
              fromBotId: coordinator.id,
              title: 'Orphaned work',
              chain: [coordinator.id, reviewer.id],
              origin: 'owner',
              createdAt: nowMs - 1_000,
              updatedAt: nowMs - 1_000,
            },
          ],
          history: [],
        }),
        'utf8',
      )
      const reloaded = new BotManager({
        userDataPath: tmp,
        platform: 'darwin',
        hostName: () => 'Local Mac',
        settings: () =>
          makeHostSettings({
            agents: { pi: { permissionModes: true } },
            startModes: { pi: 'full-access' },
            bots: { maxConcurrent: 6, allowAgentHandoff: true },
          }),
        projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
        agents: () => [fakeAgent('pi', 'Pi', true)],
        sessions: {
          ...localSessions.bridge,
          starterRank: (sessionId) => ranks.get(sessionId) ?? null,
        },
        emit: () => {},
        log: () => {},
        now: () => (nowMs += 1),
      })
      try {
        const loadSpy = vi.spyOn(BotStorage.prototype, 'loadAllBots')
        const [view1, view2, coldHandoff] = await Promise.all([
          reloaded.get(reviewer.id),
          reloaded.list(),
          reloaded.handoff({
            botId: reviewer.id,
            sessionId: coordinatorMain,
            title: 'Cold concurrent handoff',
            text: 'Run after restart',
          }),
        ])
        expect(loadSpy).toHaveBeenCalledTimes(1)
        loadSpy.mockRestore()
        expect(view1.id).toBe(reviewer.id)
        expect(view2.bots.some((b) => b.id === reviewer.id)).toBe(true)
        const coldReq = (await reloaded.workOf(reviewer.id)).find(
          (r) => r.id === coldHandoff.requestId,
        )
        expect(coldReq).toMatchObject({
          level: 'full',
          scope: { level: 'commands', web: true },
          handoffChain: [coordinator.id, reviewer.id],
        })
        // The persisted orphan handoff was settled as failed on startup reconciliation.
        expect(
          (await reloaded.get(reviewer.id)).handoffs?.find((h) => h.id === 'ho_orphan_6783'),
        ).toMatchObject({ status: 'failed' })
      } finally {
        await reloaded.dispose()
      }
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('does not settle an in-flight handoff when reconciliation runs during ensureWorkspace with Pi permissionModes off', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-6783-ws-'))
    const localSessions = makeFakeSessionBridge()
    let nowMs = 1_765_100_000_000
    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () =>
        makeHostSettings({
          agents: {},
          startModes: { pi: 'full-access' },
          bots: { maxConcurrent: 6, allowAgentHandoff: true },
        }),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('pi', 'Pi', true)],
      sessions: {
        ...localSessions.bridge,
        // Simulate piPermissionModesEnabled === false where starterRank returns null and
        // workspaceBaseLevel resolves from the Bot's configured chatLevel: 'full'.
        starterRank: () => null,
      },
      emit: () => {},
      log: () => {},
      now: () => (nowMs += 1),
    })

    try {
      await mgr.load()
      const fullGrants = [{ kind: 'computer' as const, hostId: null, level: 'full' as const }]
      const coordinator = await mgr.create({
        name: 'Coordinator',
        handle: 'coordinator',
        agentId: 'pi',
        chatLevel: 'full',
        grants: fullGrants,
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
      })
      const backend = await mgr.create({
        name: 'Backend',
        handle: 'backend',
        agentId: 'pi',
        chatLevel: 'full',
        grants: fullGrants,
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
      })
      const coordinatorMain = await mgr.ensureMainSession(coordinator.id)

      const origEnsureWorkspace = BotStorage.prototype.ensureWorkspace
      let releaseFirstWorkspace!: () => void
      let firstWorkspaceEntered!: () => void
      const firstWorkspaceReady = new Promise<void>((resolve) => {
        firstWorkspaceEntered = resolve
      })
      const firstWorkspaceGate = new Promise<void>((resolve) => {
        releaseFirstWorkspace = resolve
      })
      let ensureCalls = 0
      const ensureSpy = vi
        .spyOn(BotStorage.prototype, 'ensureWorkspace')
        .mockImplementation(async function (this: BotStorage, botId: string) {
          ensureCalls++
          if (ensureCalls === 1) {
            firstWorkspaceEntered()
            await firstWorkspaceGate
          }
          return origEnsureWorkspace.call(this, botId)
        })

      try {
        const first = mgr.handoff({
          botId: backend.id,
          sessionId: coordinatorMain,
          title: 'Workspace job 1',
          text: 'Check API layer',
        })
        await firstWorkspaceReady

        // Reconcile while job 1 is mid-dispatchToWorkspace awaiting ensureWorkspace.
        await Promise.all([mgr.get(backend.id), mgr.list(), mgr.workOf(backend.id)])
        const second = mgr.handoff({
          botId: backend.id,
          sessionId: coordinatorMain,
          title: 'Workspace job 2',
          text: 'Check DB layer',
        })
        releaseFirstWorkspace()

        const [res1, res2] = await Promise.all([first, second])
        expect(res1.requestId).toBeTruthy()
        expect(res2.requestId).toBeTruthy()
      } finally {
        ensureSpy.mockRestore()
      }

      const requests = await mgr.workOf(backend.id)
      expect(requests).toHaveLength(2)
      for (const req of requests) {
        expect(req.level).toBe('full')
        expect(req.scope).toEqual({ level: 'commands', web: true })
        expect(req.handoffChain).toEqual([coordinator.id, backend.id])
      }
      expect(localSessions.reports).toEqual([])
      expect(localSessions.handoffs.filter((h) => h.status === 'failed')).toEqual([])
      expect(
        (await mgr.get(backend.id)).handoffs?.filter((h) => h.status === 'running'),
      ).toHaveLength(2)
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('keeps manual merge action available when report_delivery misfills rule with test/build checks and empty steps (#6822)', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-6822-'))
    const localSessions = makeFakeSessionBridge()
    const removeOutcome = new Map<string, 'removed' | 'merged_kept' | 'kept' | 'gone'>()
    localSessions.bridge.botWorkChange = async () => ({
      base: 'main',
      added: 18,
      removed: 3,
      files: 2,
      uncommitted: 0,
    })
    localSessions.bridge.removeBotWorktree = async (sessionId) =>
      removeOutcome.get(sessionId) ?? 'kept'
    localSessions.bridge.isBotWorktreeMerged = async () => false

    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/local/repo', name: 'repo', missing: false, lastOpenedAt: 0 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: localSessions.bridge,
      emit: () => {},
      log: () => {},
    })

    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'Builder Bot',
        handle: 'builder-bot',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: '/local/repo', level: 'commands' }],
      })

      // 1. Worker misfills `rule` with test/build checks while `steps` is empty, then ends turn
      // with unmerged commits still in its worktree.
      const workA = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/repo',
        title: 'Fix flaky timer',
        prompt: 'Fix flaky timer. Do not push or merge on your own.',
      })
      const replyText = await mgr.reportDelivery(workA.sessionId!, {
        summary: 'Fixed flaky timer',
        checks: [
          { name: 'Type check', ok: true },
          { name: 'Tests', ok: true, count: 5 },
        ],
        checksMs: 900,
        rule: 'Run tests and build before delivery',
        steps: [],
      })
      expect(replyText).not.toMatch(/Now deliver as the rule says/i)
      expect(replyText).toMatch(/No automated git delivery steps/i)
      expect(replyText).toMatch(/leave the change committed in its worktree/i)

      removeOutcome.set(workA.sessionId!, 'kept')
      await mgr.onLocalSessionUpdate({
        sessionId: workA.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: 1_000,
        lastTurnReason: 'end_turn',
      })

      const afterTurnA = (await mgr.workOf(bot.id)).find((w) => w.id === workA.id)!
      expect(afterTurnA.status).toBe('delivered')
      expect(botDeliveryWaits(afterTurnA.delivery)).toBe(true)
      expect(isBotDeliveryPendingDecision(afterTurnA.delivery)).toBe(true)
      expect((await mgr.get(bot.id)).needsYouCount).toBeGreaterThanOrEqual(1)

      // User clicks "Merge into main" on the delivery card -> must succeed instead of rejecting.
      const sentBefore = localSessions.sent.length
      const afterMergeClick = await mgr.deliveryAction(workA.id, 'merge')
      expect(afterMergeClick.delivery?.choice).toBe('merge')
      expect(afterMergeClick.delivery?.steps).toEqual([
        { kind: 'push', state: 'todo' },
        { kind: 'merge', state: 'todo', into: 'main' },
        { kind: 'cleanup', state: 'todo' },
      ])
      expect(botDeliveryWaits(afterMergeClick.delivery)).toBe(false)
      expect(localSessions.sent.length).toBe(sentBefore + 1)
      expect(localSessions.sent.at(-1)?.text).toContain('chose to merge this change into main')

      // 2. If the worktree was actually merged before end_turn, cleanup still converges to merged.
      const workB = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/repo',
        title: 'Clean up logs',
        prompt: 'Clean up logs',
      })
      await mgr.reportDelivery(workB.sessionId!, {
        summary: 'Cleaned up logs',
        checks: [{ name: 'Tests', ok: true }],
        checksMs: 300,
        rule: 'Run tests before delivery',
        steps: [],
      })
      removeOutcome.set(workB.sessionId!, 'removed')
      await mgr.onLocalSessionUpdate({
        sessionId: workB.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: 2_000,
        lastTurnReason: 'end_turn',
      })
      await vi.waitFor(async () => {
        const latestB = (await mgr.workOf(bot.id)).find((w) => w.id === workB.id)!
        expect(botDeliveryMerged(latestB.delivery)).toBe(true)
        expect(botDeliveryWaits(latestB.delivery)).toBe(false)
      })
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('Authorized project subdirectory inheritance & owner handoff_to_bot level preservation (#7777)', () => {
  it('inherits project full-access grant to subdirectories without extra card or downgrade and auto-approves commands', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-7777-subdir-'))
    const base = await realpath(dir)
    const userDataDir = path.join(base, 'user-data')
    const homeDir = path.join(base, 'home')
    const contributeDir = path.join(homeDir, 'project', 'contribute')
    const pearlDir = path.join(contributeDir, 'Pearl')
    const easyDir = path.join(contributeDir, 'EasyR1')
    const privateChildProj = path.join(contributeDir, 'private-child')
    const privateChildSub = path.join(privateChildProj, 'src')
    const readOnlyProj = path.join(homeDir, 'project', 'readonly-parent')
    const readOnlySub = path.join(readOnlyProj, 'sub')
    await Promise.all([
      mkdir(userDataDir, { recursive: true }),
      mkdir(pearlDir, { recursive: true }),
      mkdir(easyDir, { recursive: true }),
      mkdir(privateChildSub, { recursive: true }),
      mkdir(readOnlySub, { recursive: true }),
    ])

    const localSessions = makeFakeSessionBridge()
    const ranks = new Map<string, ModeRank | null>()
    localSessions.bridge.starterRank = (sid) => ranks.get(sid) ?? null
    const answeredPerms: Array<{ sessionId: string; requestId: string; optionId?: string }> = []
    localSessions.bridge.respondWorkPermission = async (sessionId, requestId, answer) => {
      const optionId = 'optionId' in answer ? answer.optionId : undefined
      answeredPerms.push({
        sessionId,
        requestId,
        ...(optionId !== undefined ? { optionId } : {}),
      })
      return { kind: 'allow_once', optionId: optionId ?? 'allow-once', name: 'Allow once' }
    }
    const escalatedPerms: string[] = []
    localSessions.bridge.addBotWorkRequestEntry = async (_chatId, entry) => {
      escalatedPerms.push(`${entry.workSessionId}:${entry.permission?.requestId ?? ''}`)
      return `esc-${escalatedPerms.length}`
    }

    const mgr = new BotManager({
      userDataPath: userDataDir,
      platform: 'darwin',
      homeDir,
      hostName: () => 'Dev Mac',
      settings: () =>
        makeHostSettings({
          strictPermissions: false,
          startModes: { antigravity: 'dangerously-skip-permissions' },
          bots: { maxConcurrent: 20, allowAgentHandoff: true },
        }),
      sessions: localSessions.bridge,
      agents: () => [fakeAgent('antigravity', 'Antigravity', true)],
      projects: () => [
        { path: contributeDir, name: 'contribute', missing: false, lastOpenedAt: 3 },
        { path: privateChildProj, name: 'private-child', missing: false, lastOpenedAt: 2 },
        { path: readOnlyProj, name: 'readonly-parent', missing: false, lastOpenedAt: 1 },
      ],
      remote: async () => ({ ok: true, data: [] }),
      emit: () => {},
      log: () => {},
    })

    try {
      await mgr.load()
      // 1. Exact #7777 repro setup: computer: full + project: contribute (full), agent default Full access.
      const oss = await mgr.create({
        name: 'OSS Bot',
        handle: 'oss',
        agentId: 'antigravity',
        grants: [
          { kind: 'computer', hostId: null, level: 'full' },
          { kind: 'project', hostId: null, path: contributeDir, name: 'contribute', level: 'full' },
        ],
      })
      // 2. Project-only grant (no computer grant) with mixed project levels.
      const scoped = await mgr.create({
        name: 'Scoped Bot',
        handle: 'scoped',
        agentId: 'antigravity',
        grants: [
          { kind: 'project', hostId: null, path: contributeDir, name: 'contribute', level: 'full' },
          {
            kind: 'project',
            hostId: null,
            path: readOnlyProj,
            name: 'readonly-parent',
            level: 'read',
          },
        ],
      })
      // 3. Computer-only grant (no explicit project grant) still covers registered project subdirectories.
      const compOnly = await mgr.create({
        name: 'Computer Only',
        handle: 'componly',
        agentId: 'antigravity',
        grants: [{ kind: 'computer', hostId: null, level: 'full' }],
      })

      // Owner Full access session hands off to @oss -> workspace coordinator runs at 'full'.
      ranks.set('owner-full-session', 4)
      const handed = await mgr.handoff({
        botId: oss.id,
        sessionId: 'owner-full-session',
        text: 'Fix tests in Pearl and EasyR1',
        title: 'Fix sub-repos',
      })
      const wsReq = (await mgr.workOf(oss.id)).find((r) => r.id === handed.requestId)
      expect(wsReq).toMatchObject({ workspace: true, level: 'full' })

      // Dispatching to contribute/Pearl via dispatchAsking must NOT trigger ask() or downgrade to commands.
      const askSpy = vi.fn(async () => ({
        kind: 'granted' as const,
        level: 'commands' as const,
        once: true,
      }))
      const pearlRes = await mgr.dispatchAsking(
        {
          botId: oss.id,
          targetHostId: null,
          projectPath: pearlDir,
          title: 'Fix Pearl',
          prompt: 'Run uv run pytest and git push',
          parentSessionId: handed.botSessionId!,
        },
        handed.botSessionId!,
        askSpy,
      )
      expect(askSpy).not.toHaveBeenCalled()
      expect(pearlRes.ok).toBe(true)
      if (!pearlRes.ok) throw new Error(pearlRes.error)
      expect(pearlRes.request).toMatchObject({
        projectPath: pearlDir,
        extraFolder: true,
        folderAccess: 'write',
        worktree: false,
        level: 'full',
      })
      expect(pearlRes.request.once).toBeUndefined()
      expect(
        vi.mocked(localSessions.bridge.createWorkSession).mock.calls.at(-1)?.[0],
      ).toMatchObject({
        projectPath: pearlDir,
        level: 'full',
        registerProject: false,
        bot: expect.objectContaining({ sourceKind: 'handoff' }),
      })

      // Work permission for a shell command on this full-access handoff child auto-approves without escalating.
      await mgr.onWorkPermissionRequested({
        botId: oss.id,
        botRequestId: pearlRes.request.id,
        workSessionId: pearlRes.request.sessionId!,
        requestId: 'perm-uv-run-1',
        toolEntryId: 'tool-uv-run-1',
        toolTitle: 'Run command: uv run pytest',
        toolKind: 'execute',
        agentId: 'antigravity',
        hostId: null,
        hostName: 'Dev Mac',
        projectPath: pearlDir,
        locations: [],
        rawInput: JSON.stringify({ command: 'uv run pytest' }),
        reason: 'risky',
        requiresUser: false,
        permission: {
          requestId: 'perm-uv-run-1',
          risk: 'risky',
          options: [
            { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { id: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      })
      expect(answeredPerms).toContainEqual({
        sessionId: pearlRes.request.sessionId!,
        requestId: 'perm-uv-run-1',
        optionId: 'allow-once',
      })
      expect(escalatedPerms).toEqual([])

      // inspectTargetAccess recognizes contribute/EasyR1 as already authorized at 'full' for all three grant shapes.
      for (const b of [oss, scoped, compOnly]) {
        const inspected = await mgr.inspectTargetAccess({
          botId: b.id,
          sessionId: handed.botSessionId!,
          hostId: null,
          projectPath: easyDir,
          reason: 'Run EasyR1 tests',
          level: 'full',
        })
        expect(inspected).toMatchObject({ kind: 'already_authorized', level: 'full' })
      }

      // Lower-of-grant-and-caller: Full-access owner handoff into a read-only project's subdir stays 'read'.
      const scopedHanded = await mgr.handoff({
        botId: scoped.id,
        sessionId: 'owner-full-session',
        text: 'Inspect readonly sub',
      })
      const roSub = await mgr.dispatch({
        botId: scoped.id,
        targetHostId: null,
        projectPath: readOnlySub,
        title: 'Inspect readonly sub',
        prompt: 'Read files only',
        parentSessionId: scopedHanded.botSessionId!,
      })
      expect(roSub).toMatchObject({
        projectPath: readOnlySub,
        extraFolder: true,
        folderAccess: 'read',
        level: 'read',
      })

      // Lower-of-grant-and-caller: Narrower owner caller (rank 1 -> read) into full-granted subdir stays 'read'.
      ranks.set('owner-read-session', 1)
      const readHanded = await mgr.handoff({
        botId: scoped.id,
        sessionId: 'owner-read-session',
        text: 'Read Pearl',
      })
      const narrowedSub = await mgr.dispatch({
        botId: scoped.id,
        targetHostId: null,
        projectPath: pearlDir,
        title: 'Read Pearl',
        prompt: 'Inspect Pearl',
        parentSessionId: readHanded.botSessionId!,
      })
      expect(narrowedSub).toMatchObject({
        projectPath: pearlDir,
        extraFolder: true,
        level: 'read',
      })

      // Separately registered unauthorized child project and its subdir are rejected for scoped Bot.
      const unauthChild = await mgr.checkDispatchTarget({
        botId: scoped.id,
        targetHostId: null,
        projectPath: privateChildSub,
      })
      expect(unauthChild.verdict).toMatchObject({
        ok: false,
        code: 'project_unauthorized',
        matchedRegisteredProject: { path: privateChildProj, name: 'private-child' },
      })
      await expect(
        mgr.dispatch({
          botId: scoped.id,
          targetHostId: null,
          projectPath: privateChildSub,
          title: 'Sneak into private child',
          prompt: 'Read secrets',
          parentSessionId: scopedHanded.botSessionId!,
        }),
      ).rejects.toThrow()
    } finally {
      await mgr.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects symlink escapes, path traversal, secret subdirectories, and TOCTOU symlink swaps while allowing symlinked project roots', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-7777-security-'))
    const base = await realpath(dir)
    const userDataDir = path.join(base, 'user-data')
    const homeDir = path.join(base, 'home')
    const realContribute = path.join(homeDir, 'real-contribute')
    const pearlDir = path.join(realContribute, 'Pearl')
    const easyDir = path.join(realContribute, 'EasyR1')
    const gitSubDir = path.join(pearlDir, '.git')
    const sshSubDir = path.join(realContribute, '.ssh')
    const outsideSecret = path.join(homeDir, 'outside-secret')
    const outsideSub = path.join(outsideSecret, 'nested')
    const linkToContribute = path.join(homeDir, 'contribute-link')
    const escapeLink = path.join(realContribute, 'escape-link')
    const subEscapeLink = path.join(realContribute, 'sub-link')
    const toctouDir = path.join(realContribute, 'swap-target')
    await Promise.all([
      mkdir(userDataDir, { recursive: true }),
      mkdir(pearlDir, { recursive: true }),
      mkdir(easyDir, { recursive: true }),
      mkdir(gitSubDir, { recursive: true }),
      mkdir(sshSubDir, { recursive: true }),
      mkdir(outsideSub, { recursive: true }),
      mkdir(toctouDir, { recursive: true }),
    ])
    await symlink(realContribute, linkToContribute)
    await symlink(outsideSecret, escapeLink)
    await symlink(outsideSub, subEscapeLink)

    const localSessions = makeFakeSessionBridge()
    const mgr = new BotManager({
      userDataPath: userDataDir,
      platform: 'darwin',
      homeDir,
      hostName: () => 'Dev Mac',
      settings: () =>
        makeHostSettings({
          strictPermissions: false,
          bots: { maxConcurrent: 20, allowAgentHandoff: true },
        }),
      sessions: localSessions.bridge,
      agents: () => [fakeAgent('antigravity', 'Antigravity', true)],
      projects: () => [
        { path: realContribute, name: 'real-contribute', missing: false, lastOpenedAt: 1 },
      ],
      remote: async () => ({ ok: true, data: [] }),
      emit: () => {},
      log: () => {},
    })

    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'SecBot',
        handle: 'secbot',
        agentId: 'antigravity',
        chatLevel: 'full',
        grants: [
          {
            kind: 'project',
            hostId: null,
            path: realContribute,
            name: 'real-contribute',
            level: 'full',
          },
        ],
      })
      const mainId = await mgr.ensureMainSession(bot.id)
      const askSpy = vi.fn(async () => ({
        kind: 'granted' as const,
        level: 'full' as const,
        once: true,
      }))

      // 1. Symlink escape (direct and non-existent leaf) is denied as dangerous_path without calling ask().
      for (const escapePath of [escapeLink, path.join(escapeLink, 'missing-leaf')]) {
        const checked = await mgr.checkDispatchTarget({
          botId: bot.id,
          targetHostId: null,
          projectPath: escapePath,
        })
        expect(checked.verdict).toMatchObject({ ok: false, code: 'dangerous_path' })

        const res = await mgr.dispatchAsking(
          {
            botId: bot.id,
            targetHostId: null,
            projectPath: escapePath,
            title: 'Escape attempt',
            prompt: 'Read outside secret',
            source: { kind: 'main', sessionId: mainId, hostId: null },
          },
          mainId,
          askSpy,
        )
        expect(res.ok).toBe(false)
      }
      expect(askSpy).not.toHaveBeenCalled()

      // inspectTargetAccess and prepareRoutineRun also refuse symlink escapes.
      expect(
        await mgr.inspectTargetAccess({
          botId: bot.id,
          sessionId: mainId,
          hostId: null,
          projectPath: escapeLink,
          reason: 'Escape inspect',
          level: 'read',
        }),
      ).toMatchObject({ kind: 'denied' })
      expect(
        await mgr.prepareRoutineRun(bot.id, {
          id: 'r-escape',
          name: 'Escape routine',
          prompt: 'Read',
          agentId: 'antigravity',
          projectPath: escapeLink,
          options: [],
          scope: { level: 'read', web: true },
        } as unknown as Parameters<BotManager['prepareRoutineRun']>[1]),
      ).toMatchObject({ ok: false, skipReason: 'bot_unavailable' })

      // 2. Path traversal (escaping, symlink+.., and raw `..` segments) is rejected.
      for (const traversalPath of [
        path.join(realContribute, '..', 'outside-secret'),
        `${realContribute}/sub-link/../nested`,
        `${realContribute}/Pearl/../EasyR1`,
      ]) {
        await expect(
          mgr.dispatch({
            botId: bot.id,
            targetHostId: null,
            projectPath: traversalPath,
            title: 'Traversal',
            prompt: 'Traverse',
            source: { kind: 'main', sessionId: mainId, hostId: null },
          }),
        ).rejects.toThrow()
      }

      // 3. Secret/internal subdirectories (.git, .ssh) inside an authorized project are denied without calling ask().
      for (const secretSub of [gitSubDir, sshSubDir]) {
        const res = await mgr.dispatchAsking(
          {
            botId: bot.id,
            targetHostId: null,
            projectPath: secretSub,
            title: 'Secret subdir',
            prompt: 'Touch secret',
            source: { kind: 'main', sessionId: mainId, hostId: null },
          },
          mainId,
          askSpy,
        )
        expect(res.ok).toBe(false)
      }
      expect(askSpy).not.toHaveBeenCalled()

      // 4. Legitimate symlinked project root resolves cleanly to canonical subdirectory at 'full'.
      const throughLink = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: path.join(linkToContribute, 'Pearl'),
        title: 'Legit symlinked root',
        prompt: 'Run tests',
        source: { kind: 'main', sessionId: mainId, hostId: null },
      })
      expect(throughLink).toMatchObject({
        status: 'running',
        projectPath: pearlDir,
        extraFolder: true,
        level: 'full',
      })

      // 5. TOCTOU symlink swap while queued behind an in-place writer is caught and fails on drain.
      const writer1 = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: toctouDir,
        title: 'First writer',
        prompt: 'Write 1',
        source: { kind: 'main', sessionId: mainId, hostId: null },
      })
      const writer2 = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: toctouDir,
        title: 'Queued writer',
        prompt: 'Write 2',
        source: { kind: 'main', sessionId: mainId, hostId: null },
      })
      expect(writer1.status).toBe('running')
      expect(writer2.status).toBe('queued')

      // Swap toctouDir to a symlink pointing outside before writer1 completes.
      await rm(toctouDir, { recursive: true, force: true })
      await symlink(outsideSecret, toctouDir)

      await mgr.onLocalSessionUpdate({
        sessionId: writer1.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: 1000,
        lastTurnReason: 'end_turn',
      })
      await vi.waitFor(async () => {
        const latest2 = (await mgr.workOf(bot.id)).find((r) => r.id === writer2.id)
        expect(latest2?.status).toBe('failed')
      })
    } finally {
      await mgr.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves owner handoff_to_bot level cap when Strict permissions is off while clamping Strict permissions, routines, and external callers', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-7777-handoff-cap-'))
    const base = await realpath(dir)
    const userDataDir = path.join(base, 'user-data')
    const homeDir = path.join(base, 'home')
    const registeredProj = path.join(homeDir, 'registered')
    const unregisteredDir = path.join(homeDir, 'plain-unregistered')
    const unregisteredStrictDir = path.join(homeDir, 'plain-unregistered-strict')
    await Promise.all([
      mkdir(userDataDir, { recursive: true }),
      mkdir(registeredProj, { recursive: true }),
      mkdir(unregisteredDir, { recursive: true }),
      mkdir(unregisteredStrictDir, { recursive: true }),
    ])

    let strict = false
    const localSessions = makeFakeSessionBridge()
    const ranks = new Map<string, ModeRank | null>()
    localSessions.bridge.starterRank = (sid) => ranks.get(sid) ?? null

    const mgr = new BotManager({
      userDataPath: userDataDir,
      platform: 'darwin',
      homeDir,
      hostName: () => 'Dev Mac',
      settings: () =>
        makeHostSettings({
          strictPermissions: strict,
          startModes: { antigravity: 'dangerously-skip-permissions' },
          bots: { maxConcurrent: 20, allowAgentHandoff: true },
        }),
      sessions: localSessions.bridge,
      agents: () => [fakeAgent('antigravity', 'Antigravity', true)],
      projects: () => [
        { path: registeredProj, name: 'registered', missing: false, lastOpenedAt: 1 },
      ],
      remote: async () => ({ ok: true, data: [] }),
      webhooks: {
        secret: () => null,
        setSecret: async () => {},
        baseUrl: () => 'https://relay.example/hooks/',
        changed: () => {},
        fetch: globalThis.fetch,
      },
      emit: () => {},
      log: () => {},
    })

    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'CoordBot',
        handle: 'coord',
        agentId: 'antigravity',
        grants: [{ kind: 'project', hostId: null, path: registeredProj, level: 'full' }],
      })
      const narrowBot = await mgr.create({
        name: 'NarrowBot',
        handle: 'narrow',
        agentId: 'antigravity',
        chatLevel: 'write',
        grants: [{ kind: 'project', hostId: null, path: registeredProj, level: 'full' }],
      })

      const tools = new BotTools({
        list: () => mgr.list(),
        get: (id) => mgr.get(id),
        findByHandle: () => null,
        create: (d) => mgr.create(d),
        update: (id, c) => mgr.update(id, c),
        delete: (id) => mgr.delete(id),
        inspectTargetAccess: (p) => mgr.inspectTargetAccess(p),
        applyTargetAccessGrant: (p) => mgr.applyTargetAccessGrant(p),
        workOf: (id) => mgr.workOf(id),
        handoff: (p) => mgr.handoff(p),
        countSessions: (id) => mgr.countSessions(id),
        allowAgentHandoff: () => true,
        botIdOfSession: (sid) =>
          mgr.botIdOfMainSession(sid) ?? (mgr.isFolderWorkSession(sid) ? bot.id : null),
        sessionAgent: () => 'antigravity',
        agents: () => [fakeAgent('antigravity', 'Antigravity', true)],
        gate: () => 'allow',
        ask: () => null,
        settle: () => {},
        askTargetAccess: () => null,
      })

      // 1. Owner Full access handoff_to_bot preserves 'full' cap in folderDispatchLevel & dispatchAsking
      //    when Strict permissions is off, and clamps to 'commands' when Strict permissions is on.
      ranks.set('owner-full', 4)
      const ownerHandoff = await mgr.handoff({
        botId: bot.id,
        sessionId: 'owner-full',
        text: 'Work in plain folder',
      })
      const wsFullSession = ownerHandoff.botSessionId!
      expect(mgr.folderDispatchLevel(wsFullSession)).toBe('full')

      const autoFull = await mgr.dispatchAsking(
        {
          botId: bot.id,
          targetHostId: null,
          projectPath: unregisteredDir,
          title: 'Unregistered under owner full handoff',
          prompt: 'Run command',
          parentSessionId: wsFullSession,
        },
        wsFullSession,
        (ask) =>
          tools.requestForDispatch(
            { sessionId: wsFullSession, project: '' },
            {
              ...ask,
              level: mgr.folderDispatchLevel(wsFullSession),
              reason: 'Start work',
            },
          ),
      )
      expect(autoFull.ok).toBe(true)
      if (!autoFull.ok) throw new Error(autoFull.error)
      expect(autoFull.request).toMatchObject({
        projectPath: unregisteredDir,
        extraFolder: true,
        once: true,
        level: 'full',
      })

      // Flip Strict permissions ON -> folderDispatchLevel clamps to 'commands' for a fresh unregistered folder.
      strict = true
      expect(mgr.folderDispatchLevel(wsFullSession)).toBe('commands')
      const strictRes = await mgr.dispatchAsking(
        {
          botId: bot.id,
          targetHostId: null,
          projectPath: unregisteredStrictDir,
          title: 'Unregistered under strict permissions',
          prompt: 'Run command',
          parentSessionId: wsFullSession,
        },
        wsFullSession,
        (ask) =>
          tools.requestForDispatch(
            { sessionId: wsFullSession, project: '' },
            {
              ...ask,
              level: mgr.folderDispatchLevel(wsFullSession),
              reason: 'Start work',
            },
          ),
      )
      expect(strictRes.ok).toBe(true)
      if (!strictRes.ok) throw new Error(strictRes.error)
      expect(strictRes.request.level).toBe('commands')
      strict = false

      // 2. Narrower owner caller (rank 3 -> commands, rank 1 -> read) and narrower target Bot ('write') stay bounded.
      ranks.set('owner-auto', 3)
      const autoHandoff = await mgr.handoff({
        botId: bot.id,
        sessionId: 'owner-auto',
        text: 'Auto task',
      })
      expect(mgr.folderDispatchLevel(autoHandoff.botSessionId!)).toBe('commands')

      ranks.set('owner-read', 1)
      const readHandoff = await mgr.handoff({
        botId: bot.id,
        sessionId: 'owner-read',
        text: 'Read task',
      })
      expect(mgr.folderDispatchLevel(readHandoff.botSessionId!)).toBe('read')

      const narrowHandoff = await mgr.handoff({
        botId: narrowBot.id,
        sessionId: 'owner-full',
        text: 'Narrow target task',
      })
      expect(mgr.folderDispatchLevel(narrowHandoff.botSessionId!)).toBe('write')

      // 3. Owner-initiated @Bot (byUser: true) in main chat preserves owner caller cap when Strict permissions is off,
      //    clamps under Strict permissions, and respects read-only caller ceiling.
      const mainHandoffFull = await mgr.handoff({
        byUser: true,
        botId: bot.id,
        sessionId: 'owner-full',
        text: 'Handle via main',
      })
      const mainSessionId = mainHandoffFull.botSessionId
      ranks.set(mainSessionId, 4)
      expect(mgr.mainDispatchLevel(bot.id, mainSessionId)).toBe('full')
      strict = true
      expect(mgr.mainDispatchLevel(bot.id, mainSessionId)).toBe('commands')
      strict = false
      // Finish the full main handoff turn so we can test a read-only @Bot handoff turn next.
      await mgr.onLocalSessionUpdate({
        sessionId: mainSessionId,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: 2000,
        lastTurnReason: 'end_turn',
      })
      await mgr.handoff({
        byUser: true,
        botId: bot.id,
        sessionId: 'owner-read',
        text: 'Read-only main handoff',
      })
      expect(mgr.mainDispatchLevel(bot.id, mainSessionId)).toBe('read')

      // 4. Non-owner / routine / external callers stay strictly clamped at 'commands' even with maxLevel: 'full' and Strict off.
      const routineWs = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        title: 'Routine coordinator',
        prompt: 'Run nightly',
        source: { kind: 'routine', routineId: 'rt-1', runId: 'run-1' },
      })
      expect(routineWs.level).toBe('full')
      expect(mgr.folderDispatchLevel(routineWs.sessionId!)).toBe('commands')

      const peerBot = await mgr.create({
        name: 'PeerBot',
        handle: 'peerbot',
        agentId: 'antigravity',
        grants: [{ kind: 'project', hostId: null, path: registeredProj, level: 'full' }],
      })
      const routineHandoff = await mgr.handoff({
        botId: peerBot.id,
        sessionId: routineWs.sessionId!,
        text: 'Routine delegated work',
      })
      expect(mgr.folderDispatchLevel(routineHandoff.botSessionId!)).toBe('commands')

      // External channel & webhook with maxLevel: 'full' stay clamped at 'commands'.
      const chKey = 'plugin:slack:bot'
      await mgr.bindChannel(bot.id, chKey, { enabled: true, maxLevel: 'full' })
      const channelWs = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        title: 'Channel ws',
        prompt: 'Handle channel message',
        source: { kind: 'channel', channelKey: chKey, chatId: 'ch-1' },
      })
      expect(channelWs.level).toBe('full')
      expect(mgr.folderDispatchLevel(channelWs.sessionId!)).toBe('commands')

      const hook = await mgr.createWebhook(bot.id, {
        name: 'Full Hook',
        instruction: 'Handle webhook',
        maxLevel: 'full',
      })
      const webhookWs = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        title: 'Webhook ws',
        prompt: 'Handle webhook',
        source: { kind: 'webhook', webhookId: hook.webhookId },
      })
      expect(webhookWs.level).toBe('full')
      expect(mgr.folderDispatchLevel(webhookWs.sessionId!)).toBe('commands')

      // External group chat (outside chat) with maxLevel: 'full' & rank 4 stays clamped at 'commands'.
      const rawBot = (mgr as unknown as { bots: Map<string, Bot> }).bots.get(bot.id)!
      const groupSessionId = 'outside-group-7777'
      rawBot.chats = [
        ...(rawBot.chats ?? []),
        {
          id: 'chat-group-7777',
          kind: 'channel',
          sessionId: groupSessionId,
          title: 'External Group',
          archived: false,
          createdAt: 1,
          updatedAt: 1,
          channel: { channelKey: chKey, chatId: 'grp-1' },
        },
      ]
      ranks.set(groupSessionId, 4)
      expect(mgr.mainDispatchLevel(bot.id, groupSessionId)).toBe('read')
      localSessions.bridge.turnLevel = () => 'full'
      expect(mgr.mainDispatchLevel(bot.id, groupSessionId)).toBe('commands')
    } finally {
      await mgr.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('Bot worktree source base branch delivery target and resilient discard (#7492)', () => {
  it('records worktreeBase from created worktree, defaults delivery card Merge to dev, and persists baseBranch across reload', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-7492-merge-'))
    const localSessions = makeFakeSessionBridge()
    localSessions.bridge.createWorkSession = vi.fn(async (params) => {
      const id = `work-7492-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      return {
        sessionId: id,
        branch: 'kettu/dev-feature',
        worktree: true,
        baseBranch: params.baseBranch ?? 'dev',
      }
    })
    // Simulate botWorkChange returning null (e.g. git status unavailable) so request.worktreeBase must sustain delivery.base.
    localSessions.bridge.botWorkChange = vi.fn(async () => null)
    localSessions.bridge.removeBotWorktree = vi.fn(async () => 'kept' as const)
    localSessions.bridge.worktreeState = () => 'active'

    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/local/repo', name: 'repo', missing: false, lastOpenedAt: 0 }],
      agents: () => [fakeAgent('codex', 'Codex', true)],
      sessions: localSessions.bridge,
      emit: () => {},
      log: () => {},
    })
    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'Dev Bot',
        handle: 'dev-bot-7492',
        agentId: 'codex',
        grants: [{ kind: 'project', hostId: null, path: '/local/repo', level: 'commands' }],
      })

      const work = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/repo',
        title: 'Dev feature',
        prompt: 'Implement on dev',
        baseBranch: 'dev',
      })
      expect(work.baseBranch).toBe('dev')
      expect(work.worktreeBase).toBe('dev')
      expect(localSessions.bridge.createWorkSession).toHaveBeenCalledWith(
        expect.objectContaining({ baseBranch: 'dev' }),
      )

      await mgr.reportDelivery(work.sessionId!, {
        summary: 'Implemented dev feature',
        checks: [{ name: 'Tests', ok: true }],
        checksMs: 800,
        rule: null,
        steps: [],
      })

      const reported = (await mgr.workOf(bot.id)).find((r) => r.id === work.id)!
      expect(reported.delivery?.base).toBe('dev')
      expect(botDeliveryWaits(reported.delivery)).toBe(true)

      const mergedClick = await mgr.deliveryAction(work.id, 'merge')
      expect(mergedClick.delivery?.choice).toBe('merge')
      expect(mergedClick.delivery?.steps).toEqual([
        { kind: 'push', state: 'todo' },
        { kind: 'merge', state: 'todo', into: 'dev' },
        { kind: 'cleanup', state: 'todo' },
      ])
      const mergePrompt = localSessions.sent.at(-1)?.text ?? ''
      expect(mergePrompt).toContain('merge this change into dev')
      expect(mergePrompt).not.toContain('into main')

      // Reloading BotManager from disk preserves both explicit baseBranch and resolved worktreeBase.
      const reloadedMgr = new BotManager({
        userDataPath: tmp,
        platform: 'darwin',
        hostName: () => 'Local Mac',
        settings: () => makeHostSettings(),
        projects: () => [{ path: '/local/repo', name: 'repo', missing: false, lastOpenedAt: 0 }],
        agents: () => [fakeAgent('codex', 'Codex', true)],
        sessions: localSessions.bridge,
        emit: () => {},
        log: () => {},
      })
      try {
        await reloadedMgr.load()
        const persisted = (await reloadedMgr.workOf(bot.id)).find((r) => r.id === work.id)!
        expect(persisted.baseBranch).toBe('dev')
        expect(persisted.worktreeBase).toBe('dev')
        expect(persisted.delivery?.base).toBe('dev')
      } finally {
        await reloadedMgr.dispose()
      }

      // Invalid explicit baseBranch is rejected cleanly before dispatch.
      await expect(
        mgr.dispatch({
          botId: bot.id,
          targetHostId: null,
          projectPath: '/local/repo',
          title: 'Bad base',
          prompt: 'Should fail',
          baseBranch: '--all',
        }),
      ).rejects.toThrow(/baseBranch is not a branch or commit/i)
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('clears delivery card cleanly and idempotently on Discard when worktree/branch/project is missing or remote returns not_found', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-7492-discard-'))
    const localSessions = makeFakeSessionBridge()
    let removeMode: 'enoent' | 'not_found' | 'locked' | 'gone' = 'enoent'
    localSessions.bridge.createWorkSession = vi.fn(async () => ({
      sessionId: `work-d-${Math.random().toString(36).slice(2, 8)}`,
      branch: 'kettu/already-cleaned',
      worktree: true,
      baseBranch: 'dev',
    }))
    localSessions.bridge.botWorkChange = vi.fn(async () => ({
      base: 'dev',
      added: 5,
      removed: 1,
      files: 1,
      uncommitted: 0,
    }))
    localSessions.bridge.removeBotWorktree = vi.fn(async () => {
      if (removeMode === 'enoent') {
        throw Object.assign(new Error('spawn git ENOENT: no such file or directory'), {
          code: 'ENOENT',
        })
      }
      if (removeMode === 'not_found') {
        throw new HostError('not_found', 'No worktree to remove')
      }
      if (removeMode === 'locked') {
        throw new HostError('git_error', 'worktree is locked by user')
      }
      return 'gone' as const
    })
    localSessions.bridge.worktreeState = () => 'active'

    const remoteTargets = [
      {
        hostId: 'host-linux',
        name: 'Linux',
        platform: 'linux' as const,
        online: true,
        self: false,
        projects: [{ path: '/srv/api', name: 'api' }],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: null,
      },
    ]

    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/local/repo', name: 'repo', missing: false, lastOpenedAt: 0 }],
      agents: () => [fakeAgent('codex', 'Codex', true)],
      sessions: localSessions.bridge,
      remote: async (call) => {
        if (call.kind === 'list_targets') return { ok: true, data: remoteTargets }
        if (call.kind === 'dispatch_session') {
          return {
            ok: true,
            data: {
              sessionId: 'remote-sess-7492',
              branch: 'kettu/rem',
              worktree: true,
              baseBranch: 'dev',
            },
          }
        }
        if (call.kind === 'work_delivery' && call.op === 'read') {
          return {
            ok: true,
            data: {
              delivery: {
                summary: 'Remote dev change',
                checks: [{ name: 'Tests', ok: true }],
                checksMs: 500,
                rule: null,
                steps: [],
                base: 'dev',
                added: 3,
                removed: 0,
                files: 1,
                reportedAt: 100,
              },
            },
          }
        }
        if (call.kind === 'work_delivery' && call.op === 'clean') {
          if (call.why === 'merged') return { ok: true, data: { result: 'kept' } }
          return { ok: false, code: 'not_found', message: 'Session or worktree not found' }
        }
        if (call.kind === 'work_delivery' && call.op === 'sync') {
          return { ok: true, data: {} }
        }
        return { ok: true, data: {} }
      },
      emit: () => {},
      log: () => {},
    })
    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'Discard Bot',
        handle: 'discard-bot-7492',
        agentId: 'codex',
        grants: [
          { kind: 'project', hostId: null, path: '/local/repo', level: 'commands' },
          { kind: 'computer', hostId: 'host-linux', level: 'commands' },
        ],
      })

      // 1. Project dir renamed/moved (ENOENT): discard clears card cleanly with cleanedAt stamped.
      removeMode = 'enoent'
      const workMoved = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/repo',
        title: 'Moved repo task',
        prompt: 'Work on dev',
      })
      await mgr.reportDelivery(workMoved.sessionId!, {
        summary: 'Done before repo moved',
        checks: [{ name: 'Tests', ok: true }],
        checksMs: 300,
        rule: null,
        steps: [],
      })
      const afterMovedDiscard = await mgr.deliveryAction(workMoved.id, 'discard')
      expect(afterMovedDiscard.delivery?.choice).toBe('discard')
      expect(afterMovedDiscard.delivery?.cleanedAt).toBeDefined()
      expect(botDeliveryWaits(afterMovedDiscard.delivery)).toBe(false)

      // Calling discard a second time is idempotent (no conflict thrown).
      const afterSecondDiscard = await mgr.deliveryAction(workMoved.id, 'discard')
      expect(afterSecondDiscard.delivery?.choice).toBe('discard')
      expect(afterSecondDiscard.delivery?.cleanedAt).toBe(afterMovedDiscard.delivery?.cleanedAt)

      // 2. Transient/locked removal error still settles card (`choice: 'discard'`, cleanedAt unset),
      //    and a retry once unlocked/gone upgrades cleanedAt idempotently.
      removeMode = 'locked'
      const workLocked = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/repo',
        title: 'Locked worktree task',
        prompt: 'Work on dev',
      })
      await mgr.reportDelivery(workLocked.sessionId!, {
        summary: 'Done on locked worktree',
        checks: [{ name: 'Tests', ok: true }],
        checksMs: 300,
        rule: null,
        steps: [],
      })
      const afterLockedDiscard = await mgr.deliveryAction(workLocked.id, 'discard')
      expect(afterLockedDiscard.delivery?.choice).toBe('discard')
      expect(afterLockedDiscard.delivery?.cleanedAt).toBeUndefined()
      expect(botDeliveryWaits(afterLockedDiscard.delivery)).toBe(false)

      removeMode = 'not_found'
      const afterRetryDiscard = await mgr.deliveryAction(workLocked.id, 'discard')
      expect(afterRetryDiscard.delivery?.choice).toBe('discard')
      expect(afterRetryDiscard.delivery?.cleanedAt).toBeDefined()

      // 3. Remote work whose session/worktree was already deleted returns not_found -> cleared cleanly.
      const remoteWork = await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/api',
        title: 'Remote discard task',
        prompt: 'Work on remote dev',
      })
      await mgr.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-linux',
        sessionId: remoteWork.sessionId!,
        status: 'ready',
        permissionCount: 0,
        deliveryAt: 100,
      })
      await vi.waitFor(async () => {
        const current = (await mgr.workOf(bot.id)).find((r) => r.id === remoteWork.id)
        expect(current?.delivery?.base).toBe('dev')
      })
      const afterRemoteDiscard = await mgr.deliveryAction(remoteWork.id, 'discard')
      expect(afterRemoteDiscard.delivery?.choice).toBe('discard')
      expect(afterRemoteDiscard.delivery?.cleanedAt).toBeDefined()
      expect(botDeliveryWaits(afterRemoteDiscard.delivery)).toBe(false)
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('exposes multi-repo info in listTargets and rejects >8-repo worktrees upfront before after-queue wait (#7726)', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-7726-'))
    const localSessions = makeFakeSessionBridge()
    const repos64 = Array.from({ length: 64 }, (_, i) => `repo-${String(i + 1).padStart(2, '0')}`)
    const localRepos10 = Array.from(
      { length: 10 },
      (_, i) => `pkg-${String(i + 1).padStart(2, '0')}`,
    )
    const remoteDispatches: unknown[] = []

    const remoteTargets = [
      {
        hostId: 'host-linux',
        name: 'Build Linux',
        platform: 'linux' as const,
        online: true,
        self: false,
        projects: [
          { path: '/srv/api', name: 'api' },
          {
            path: '/srv/mono-64',
            name: 'mono-64',
            multiRepo: true as const,
            repositories: repos64,
            defaultWorktreeRepositories: 'explicit_required' as const,
          },
          {
            path: '/srv/mono-configured',
            name: 'mono-configured',
            multiRepo: true as const,
            repositories: repos64,
            defaultWorktreeRepositories: ['repo-01'],
          },
          {
            path: '/srv/dup-repos',
            name: 'dup-repos',
            multiRepo: true as const,
            repositories: ['apps/api', 'services/api', 'web'],
            defaultWorktreeRepositories: 'all' as const,
          },
        ],
        agents: [{ id: 'codex' as const, name: 'Codex', ready: true, mcp: true }],
        load: { cpuPct: null, memPct: null, workingSessions: 0 },
      },
    ]

    const localProjects = [
      { path: '/local/single', name: 'single', missing: false, lastOpenedAt: 0 },
      {
        path: '/local/mono-10',
        name: 'mono-10',
        missing: false,
        lastOpenedAt: 0,
        repositories: [
          { path: '/local/mono-10', name: 'mono-10', source: 'root' as const, git: false },
          ...localRepos10.map((name) => ({
            path: `/local/mono-10/${name}`,
            name,
            source: 'discovered' as const,
            git: true,
          })),
        ],
      },
    ]

    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => makeHostSettings(),
      projects: () => localProjects,
      projectsScanned: async () => localProjects,
      agents: () => [fakeAgent('codex', 'Codex', true)],
      sessions: localSessions.bridge,
      remote: async (call) => {
        if (call.kind === 'list_targets') return { ok: true, data: remoteTargets }
        if (call.kind === 'dispatch_session') {
          remoteDispatches.push(call)
          return {
            ok: true,
            data: {
              sessionId: `remote-sess-${remoteDispatches.length}`,
              branch: 'kettu/rem',
              worktree: call.worktree,
            },
          }
        }
        return { ok: true, data: {} }
      },
      emit: () => {},
      log: () => {},
    })

    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'MultiRepo Bot',
        handle: 'multirepo-bot-7726',
        agentId: 'codex',
        grants: [
          { kind: 'computer', hostId: null, level: 'commands' },
          { kind: 'computer', hostId: 'host-linux', level: 'commands' },
        ],
      })

      // 1. listTargets exposes local AND remote multi-repo metadata & default hints.
      const listed = await mgr.listTargets(bot.id)
      const localHost = listed.find((h) => h.hostId === null)
      const remoteHost = listed.find((h) => h.hostId === 'host-linux')
      expect(localHost?.projects).toEqual([
        { path: '/local/single', name: 'single' },
        {
          path: '/local/mono-10',
          name: 'mono-10',
          multiRepo: true,
          repositories: localRepos10,
          defaultWorktreeRepositories: 'explicit_required',
        },
      ])
      expect(remoteHost?.projects.find((p) => p.path === '/srv/mono-64')).toMatchObject({
        multiRepo: true,
        repositories: repos64,
        defaultWorktreeRepositories: 'explicit_required',
      })

      // Start an active predecessor work request that stays running.
      const predecessor = await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/api',
        title: 'Step 1',
        prompt: 'Prepare release',
      })
      expect(predecessor.status).toBe('running')

      // 2. Write-capable dispatch with `after` to remote 64-repo project WITHOUT `repositories`
      //    fails immediately BEFORE queuing behind `predecessor`.
      await expect(
        mgr.dispatch({
          botId: bot.id,
          targetHostId: 'host-linux',
          projectPath: '/srv/mono-64',
          title: 'Step 2 missing repos',
          prompt: 'Edit repo-01',
          after: predecessor.id,
        }),
      ).rejects.toMatchObject({
        code: 'invalid_params',
        message: expect.stringContaining(
          '64 Git repositories found, exceeding the default limit of 8',
        ),
      })

      // Same via dispatchAsking returns ok: false with code: 'invalid_params' and leaves zero queued requests.
      const askingErr = await mgr.dispatchAsking(
        {
          botId: bot.id,
          targetHostId: 'host-linux',
          projectPath: '/srv/mono-64',
          title: 'Step 2 asking missing repos',
          prompt: 'Edit repo-01',
          after: predecessor.id,
        },
        bot.mainSessionId!,
        async () => ({ kind: 'not_granted', message: 'unexpected ask', waiting: false }),
      )
      expect(askingErr).toMatchObject({
        ok: false,
        code: 'invalid_params',
        error: expect.stringContaining('repo-01'),
      })

      // Local >8-repo project with `after` and no `repositories` also rejects upfront.
      await expect(
        mgr.dispatch({
          botId: bot.id,
          targetHostId: null,
          projectPath: '/local/mono-10',
          title: 'Local missing repos',
          prompt: 'Edit pkg-01',
          after: predecessor.id,
        }),
      ).rejects.toMatchObject({
        code: 'invalid_params',
        message: expect.stringContaining(
          '10 Git repositories found, exceeding the default limit of 8',
        ),
      })

      // Ambiguous bare repo name with `after` rejects upfront before queuing.
      await expect(
        mgr.dispatch({
          botId: bot.id,
          targetHostId: 'host-linux',
          projectPath: '/srv/dup-repos',
          title: 'Ambiguous repo name',
          prompt: 'Edit api',
          repositories: ['api'],
          after: predecessor.id,
        }),
      ).rejects.toMatchObject({
        code: 'invalid_params',
        message: expect.stringContaining('matches multiple repositories'),
      })

      // Verify none of the rejected dispatches entered the queue or called remote dispatch_session.
      expect(await mgr.workOf(bot.id)).toHaveLength(1)
      expect(remoteDispatches).toHaveLength(1)

      // 3. Providing explicit `repositories` (including deep sub-repo) queues cleanly behind `predecessor`.
      const queuedExplicit = await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/mono-64',
        title: 'Step 2 with explicit repo',
        prompt: 'Edit repo-01',
        repositories: ['repo-01', 'deep/level3/service'],
        after: predecessor.id,
      })
      expect(queuedExplicit.status).toBe('queued')
      expect(queuedExplicit.waitsFor).toBe(predecessor.id)
      expect(queuedExplicit.repositories).toEqual(['repo-01', 'deep/level3/service'])

      // 4. Configured default worktree repos on a >8-repo project allows omitting `repositories`.
      const queuedConfigured = await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/mono-configured',
        title: 'Step 2 configured default',
        prompt: 'Edit default repo',
        after: predecessor.id,
      })
      expect(queuedConfigured.status).toBe('queued')
      expect(queuedConfigured.waitsFor).toBe(predecessor.id)

      // 5. Read-only mode (no worktree created) on a >8-repo project queues cleanly without `repositories`.
      const queuedReadOnly = await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/mono-64',
        title: 'Step 2 read-only audit',
        prompt: 'Inspect repo-01',
        mode: 'read-only',
        after: predecessor.id,
      })
      expect(queuedReadOnly.status).toBe('queued')
      expect(queuedReadOnly.worktree).toBe(false)
      expect(queuedReadOnly.waitsFor).toBe(predecessor.id)
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('settles waiting delivery cards and sidebar attention when user replies in chat or reworks via send_message', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-delivery-chat-'))
    const localSessions = makeFakeSessionBridge()
    let clock = 10_000
    let seq = 0
    const cardUpdates: Array<{ sessionId: string; requestId: string; passedAt?: number }> = []
    localSessions.bridge.createWorkSession = vi.fn(async () => ({
      sessionId: `work-chat-${++seq}`,
      branch: `kettu/task-${seq}`,
      worktree: true,
      baseBranch: 'dev',
    }))
    localSessions.bridge.botWorkChange = vi.fn(async () => ({
      base: 'dev',
      added: 12,
      removed: 3,
      files: 2,
      uncommitted: 0,
    }))
    localSessions.bridge.removeBotWorktree = vi.fn(async () => 'kept' as const)
    localSessions.bridge.worktreeState = () => 'active'
    localSessions.bridge.upsertRequestCard = vi.fn(async (sessionId, draft) => {
      if (draft.kind === 'bot_delivery') {
        cardUpdates.push({
          sessionId,
          requestId: draft.requestId,
          passedAt: draft.delivery.passedAt,
        })
      }
    })

    let remoteDelivery: BotDelivery = {
      summary: 'Remote work',
      checks: [{ name: 'Tests', ok: true }],
      checksMs: 400,
      rule: null,
      steps: [],
      base: 'dev',
      added: 4,
      removed: 1,
      files: 1,
      reportedAt: 10_500,
    }
    const remoteSynced: BotDelivery[] = []
    const remoteTargets = [
      {
        hostId: 'host-linux',
        name: 'Linux',
        platform: 'linux' as const,
        online: true,
        self: false,
        projects: [{ path: '/srv/api', name: 'api' }],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: null,
      },
    ]

    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/local/repo', name: 'repo', missing: false, lastOpenedAt: 0 }],
      agents: () => [fakeAgent('codex', 'Codex', true)],
      sessions: localSessions.bridge,
      remote: async (call) => {
        if (call.kind === 'list_targets') return { ok: true, data: remoteTargets }
        if (call.kind === 'dispatch_session') {
          return {
            ok: true,
            data: { sessionId: 'remote-work-1', branch: 'kettu/remote-1', worktree: true },
          }
        }
        if (call.kind === 'work_delivery' && call.op === 'read') {
          return { ok: true, data: { delivery: remoteDelivery } }
        }
        if (call.kind === 'work_delivery' && call.op === 'sync') {
          remoteSynced.push(call.delivery)
          return { ok: true, data: {} }
        }
        if (call.kind === 'work_delivery' && call.op === 'clean') {
          return { ok: true, data: { result: 'kept' } }
        }
        return { ok: true, data: {} }
      },
      now: () => clock,
      emit: () => {},
      log: () => {},
    })

    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'Admin',
        handle: 'admin',
        agentId: 'codex',
        grants: [
          { kind: 'project', hostId: null, path: '/local/repo', level: 'commands' },
          { kind: 'project', hostId: 'host-linux', path: '/srv/api', level: 'commands' },
        ],
      })
      const mainSessionId = await mgr.ensureMainSession(bot.id)
      const { chatId: siblingChatId } = await mgr.newChat(bot.id)
      const sibling = await mgr.sendChat({
        botId: bot.id,
        chatId: siblingChatId,
        text: 'Other topic',
      })

      // 1. Dispatch local work in main chat and another in sibling chat; both report rule: null.
      const mainWork = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/repo',
        title: 'Add MCP tools',
        prompt: 'Implement tools',
        source: { kind: 'main', sessionId: mainSessionId, hostId: null },
      })
      const siblingWork = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/repo',
        title: 'Sibling change',
        prompt: 'Implement sibling',
        source: { kind: 'main', sessionId: sibling.sessionId, hostId: null },
      })
      await mgr.reportDelivery(mainWork.sessionId!, {
        summary: 'Added MCP tools',
        checks: [{ name: 'Tests', ok: true, count: 115 }],
        checksMs: 66_000,
        rule: null,
        steps: [],
      })
      await mgr.reportDelivery(siblingWork.sessionId!, {
        summary: 'Sibling done',
        checks: [{ name: 'Tests', ok: true }],
        checksMs: 500,
        rule: null,
        steps: [],
      })
      clock += 1_000
      await mgr.onLocalSessionUpdate({
        sessionId: mainWork.sessionId!,
        status: 'ready',
        permissionCount: 0,
        workPending: false,
        lastTurnEndedAt: clock,
        lastTurnReason: 'end_turn',
      })
      await mgr.onLocalSessionUpdate({
        sessionId: siblingWork.sessionId!,
        status: 'ready',
        permissionCount: 0,
        workPending: false,
        lastTurnEndedAt: clock,
        lastTurnReason: 'end_turn',
      })
      expect((await mgr.get(bot.id)).needsYouCount).toBe(2)

      // 2. User replies in main chat with a prompt instead of clicking the card:
      //    only main chat's waiting delivery card settles; sibling chat's card stays waiting.
      clock += 1_000
      mgr.onMainUserMessage(mainSessionId)
      await vi.waitFor(async () => {
        const view = await mgr.get(bot.id)
        expect(view.needsYouCount).toBe(1)
      })
      const afterPromptMain = (await mgr.workOf(bot.id)).find((r) => r.id === mainWork.id)!
      const afterPromptSibling = (await mgr.workOf(bot.id)).find((r) => r.id === siblingWork.id)!
      expect(afterPromptMain.delivery?.passedAt).toBe(clock)
      expect(botDeliveryWaits(afterPromptMain.delivery)).toBe(false)
      expect(botDeliveryWaits(afterPromptSibling.delivery)).toBe(true)
      await vi.waitFor(() => {
        expect(
          cardUpdates.some(
            (u) =>
              u.sessionId === mainSessionId && u.requestId === mainWork.id && u.passedAt === clock,
          ),
        ).toBe(true)
      })

      // 3. Bot reworks mainWork via send_message (Turn 2 pushes & opens PR without calling
      //    report_delivery again) -> Turn 2 finishing keeps waiting state & needsYouCount clear.
      clock += 1_000
      const rearmMain = await mgr.rearmForRework(null, mainWork.sessionId!)
      expect(rearmMain).not.toBeNull()
      await mgr.onLocalSessionUpdate({
        sessionId: mainWork.sessionId!,
        status: 'running',
        permissionCount: 0,
        workPending: false,
        lastTurnEndedAt: clock - 2_000,
        lastTurnReason: 'end_turn',
      })
      clock += 1_000
      await mgr.onLocalSessionUpdate({
        sessionId: mainWork.sessionId!,
        status: 'ready',
        permissionCount: 0,
        workPending: false,
        lastTurnEndedAt: clock,
        lastTurnReason: 'end_turn',
      })
      const afterTurn2 = (await mgr.workOf(bot.id)).find((r) => r.id === mainWork.id)!
      expect(afterTurn2.status).toBe('delivered')
      expect(botDeliveryWaits(afterTurn2.delivery)).toBe(false)
      expect((await mgr.get(bot.id)).needsYouCount).toBe(1)

      // 4. Direct rearmForRework on siblingWork (without user chat prompt) settles waiting state
      //    and restores it cleanly on rollback if sending fails.
      clock += 1_000
      const rearmSibling = await mgr.rearmForRework(null, siblingWork.sessionId!)
      expect(rearmSibling).not.toBeNull()
      expect(
        botDeliveryWaits((await mgr.workOf(bot.id)).find((r) => r.id === siblingWork.id)?.delivery),
      ).toBe(false)
      await rearmSibling!.rollback()
      expect(
        botDeliveryWaits((await mgr.workOf(bot.id)).find((r) => r.id === siblingWork.id)?.delivery),
      ).toBe(true)

      // 5. Replying directly inside a visible local work session also settles its waiting card.
      clock += 1_000
      mgr.onMainUserMessage(siblingWork.sessionId!)
      await vi.waitFor(async () => {
        const view = await mgr.get(bot.id)
        expect(view.needsYouCount).toBe(0)
      })
      expect(
        botDeliveryWaits((await mgr.workOf(bot.id)).find((r) => r.id === siblingWork.id)?.delivery),
      ).toBe(false)

      // 6. Remote delivery: chat reply syncs passedAt, re-reading the same remote report preserves
      //    passedAt, and a newer remote report clears passedAt.
      const remoteWork = await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/api',
        title: 'Remote API fix',
        prompt: 'Fix remote API',
        source: { kind: 'main', sessionId: mainSessionId, hostId: null },
      })
      await mgr.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-linux',
        sessionId: remoteWork.sessionId!,
        status: 'ready',
        permissionCount: 0,
        deliveryAt: remoteDelivery.reportedAt,
      })
      await vi.waitFor(async () => {
        const current = (await mgr.workOf(bot.id)).find((r) => r.id === remoteWork.id)
        expect(botDeliveryWaits(current?.delivery)).toBe(true)
      })
      clock += 1_000
      mgr.onMainUserMessage(mainSessionId)
      await vi.waitFor(() => {
        expect(remoteSynced.some((d) => d.passedAt === clock)).toBe(true)
      })
      // Re-reading the same reportedAt keeps passedAt intact.
      await mgr.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-linux',
        sessionId: remoteWork.sessionId!,
        status: 'ready',
        permissionCount: 0,
        deliveryAt: remoteDelivery.reportedAt,
      })
      const afterSameRemote = (await mgr.workOf(bot.id)).find((r) => r.id === remoteWork.id)!
      expect(afterSameRemote.delivery?.passedAt).toBe(clock)
      expect(botDeliveryWaits(afterSameRemote.delivery)).toBe(false)

      // A newer remote report_delivery supersedes passedAt with its fresh steps.
      remoteDelivery = {
        ...remoteDelivery,
        steps: [
          { kind: 'push', state: 'done' },
          { kind: 'pr', state: 'done', pr: 99 },
        ],
        reportedAt: clock + 500,
      }
      await mgr.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-linux',
        sessionId: remoteWork.sessionId!,
        status: 'ready',
        permissionCount: 0,
        deliveryAt: remoteDelivery.reportedAt,
      })
      await vi.waitFor(async () => {
        const latest = (await mgr.workOf(bot.id)).find((r) => r.id === remoteWork.id)
        expect(latest?.delivery?.passedAt).toBeUndefined()
        expect(latest?.delivery?.steps).toEqual([
          { kind: 'push', state: 'done' },
          { kind: 'pr', state: 'done', pr: 99 },
        ])
        expect(botDeliveryWaits(latest?.delivery)).toBe(false)
      })
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('forwards authorizedRoots for remote project/folder subdirectories across dispatch, waiting_host retry, and mixed-privilege grants, and denies remote symlink escapes in inspectTargetAccess (#8109)', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-8109-roots-'))
    const userDataDir = path.join(tmp, 'user-data')
    await mkdir(userDataDir, { recursive: true })

    let remoteOnline = true
    const remoteCalls: BotRemoteCall[] = []
    let remoteSeq = 1
    const remoteTargets = (): BotHostTarget[] => [
      {
        hostId: 'host-linux',
        name: 'Linux Box',
        platform: 'linux',
        online: remoteOnline,
        self: false,
        projects: remoteOnline
          ? [
              { path: '/srv/app', name: 'app' },
              { path: '/srv/ro-app', name: 'ro-app' },
            ]
          : [],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: remoteOnline ? { cpuPct: 10, memPct: 20, workingSessions: 0 } : null,
      },
    ]

    const localSessions = makeFakeSessionBridge()
    const mgr = new BotManager({
      userDataPath: userDataDir,
      platform: 'darwin',
      hostName: () => 'Dev Mac',
      settings: () => makeHostSettings({ bots: { maxConcurrent: 10, allowAgentHandoff: true } }),
      sessions: localSessions.bridge,
      agents: () => [fakeAgent('codex', 'Codex', true)],
      projects: () => [],
      remote: async (call) => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') {
          return { ok: true, data: remoteTargets() }
        }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: `remote-sess-${remoteSeq++}`, branch: null } }
        }
        if (call.kind === 'check_folder') {
          if (call.path === '/srv/app/escape') {
            return { ok: true, data: { ok: true, path: '/srv/outside', name: 'outside' } }
          }
          return {
            ok: true,
            data: { ok: true, path: call.path, name: path.posix.basename(call.path) },
          }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: () => {},
    })

    const lastDispatch = () =>
      [...remoteCalls]
        .reverse()
        .find(
          (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
            c.kind === 'dispatch_session',
        )

    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'RemoteRootsBot',
        handle: 'remoteroots',
        agentId: 'codex',
        chatLevel: 'full',
        grants: [
          { kind: 'project', hostId: 'host-linux', path: '/srv/app', name: 'app', level: 'full' },
          {
            kind: 'folder',
            hostId: 'host-linux',
            path: '/srv/app/docs',
            name: 'docs',
            level: 'read',
          },
          {
            kind: 'project',
            hostId: 'host-linux',
            path: '/srv/ro-app',
            name: 'ro-app',
            level: 'read',
          },
          {
            kind: 'folder',
            hostId: 'host-linux',
            path: '/srv/ro-app/notes',
            name: 'notes',
            level: 'write',
          },
          {
            kind: 'folder',
            hostId: 'host-linux',
            path: '/srv/logs',
            name: 'logs',
            level: 'read',
          },
        ],
      })
      const mainId = await mgr.ensureMainSession(bot.id)

      // 1. Remote project subdirectory forwards authorizedRoots: ['/srv/app'].
      await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/app/packages/api',
        title: 'Remote project sub',
        prompt: 'Check api',
        source: { kind: 'main', sessionId: mainId },
      })
      expect(lastDispatch()).toMatchObject({
        projectPath: '/srv/app/packages/api',
        extraFolder: true,
        authorizedRoots: ['/srv/app'],
      })

      // 2. Remote explicit extra_folder exact match omits authorizedRoots; subdirectory forwards it.
      await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/logs',
        title: 'Exact extra folder',
        prompt: 'Read logs',
        source: { kind: 'main', sessionId: mainId },
      })
      expect(lastDispatch()?.authorizedRoots).toBeUndefined()

      await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/logs/2026',
        title: 'Nested extra folder',
        prompt: 'Read 2026 logs',
        source: { kind: 'main', sessionId: mainId },
      })
      expect(lastDispatch()).toMatchObject({
        projectPath: '/srv/logs/2026',
        extraFolder: true,
        authorizedRoots: ['/srv/logs'],
      })

      // 3. Mixed privilege: read-only exact folder inside full-access project inherits 'full' from
      //    '/srv/app', so containment in '/srv/app' MUST be enforced.
      await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/app/docs',
        title: 'Elevated docs folder',
        prompt: 'Edit docs',
        source: { kind: 'main', sessionId: mainId },
      })
      expect(lastDispatch()).toMatchObject({
        projectPath: '/srv/app/docs',
        authorizedRoots: ['/srv/app'],
      })

      // 4. Mixed privilege: write folder inside read-only project must ONLY contain within the
      //    write folder '/srv/ro-app/notes' (not '/srv/ro-app').
      await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/ro-app/notes/drafts',
        title: 'Write subdir inside read-only project',
        prompt: 'Update drafts',
        source: { kind: 'main', sessionId: mainId },
      })
      expect(lastDispatch()).toMatchObject({
        projectPath: '/srv/ro-app/notes/drafts',
        authorizedRoots: ['/srv/ro-app/notes'],
      })

      // 5. Offline waiting_host request preserves and recomputes authorizedRoots when host returns online.
      remoteOnline = false
      const held = await mgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/app/queued-sub',
        title: 'Offline remote sub',
        prompt: 'Wait for host',
        source: { kind: 'main', sessionId: mainId },
      })
      expect(held.status).toBe('waiting_host')
      expect(held.authorizedRoots).toEqual(['/srv/app'])

      remoteOnline = true
      await mgr.retryPending(held.id)
      expect(lastDispatch()).toMatchObject({
        projectPath: '/srv/app/queued-sub',
        authorizedRoots: ['/srv/app'],
      })

      // 6. inspectTargetAccess denies a remote symlink subdirectory that resolves outside '/srv/app'.
      const inspected = await mgr.inspectTargetAccess({
        botId: bot.id,
        sessionId: mainId,
        hostId: 'host-linux',
        projectPath: '/srv/app/escape',
        reason: 'Inspect remote escape',
        level: 'read',
      })
      expect(inspected).toMatchObject({ kind: 'denied' })
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('Cross-Bot handoff_to_bot Full access ceiling, optional mode narrowing, and fail-closed guards (#6722)', () => {
  it('honors min(callerLevel, max(targetHighestGrant, targetConfiguredLevel)) without locking to stale default main chat, enforces narrowing-only mode, and keeps outside work at its level', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-6722-'))
    const localSessions = makeFakeSessionBridge()
    const ranks = new Map<string, ModeRank | null>()
    localSessions.bridge.starterRank = (sid) => ranks.get(sid) ?? null
    let claudeStartMode: string | undefined
    const remoteCalls: BotRemoteCall[] = []
    let remoteSeq = 1

    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Dev Mac',
      settings: () =>
        makeHostSettings({
          startModes: claudeStartMode ? { 'claude-code': claudeStartMode } : {},
          bots: { maxConcurrent: 20, allowAgentHandoff: true },
        }),
      sessions: localSessions.bridge,
      agents: () => [
        fakeAgent('antigravity', 'Antigravity', true),
        fakeAgent('claude-code', 'Claude Code', true),
      ],
      projects: () => [
        { path: '/Users/dev/full-app', name: 'full-app', missing: false, lastOpenedAt: 1 },
        { path: '/Users/dev/cmd-app', name: 'cmd-app', missing: false, lastOpenedAt: 1 },
        { path: '/Users/dev/write-app', name: 'write-app', missing: false, lastOpenedAt: 1 },
        { path: '/Users/dev/read-app', name: 'read-app', missing: false, lastOpenedAt: 1 },
      ],
      remote: async (call) => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'host-linux',
                name: 'Linux Box',
                platform: 'linux',
                online: true,
                self: false,
                projects: [
                  { path: '/srv/cmd-app', name: 'cmd-app' },
                  { path: '/srv/write-app', name: 'write-app' },
                  { path: '/srv/read-app', name: 'read-app' },
                ],
                agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
                load: { cpuPct: null, memPct: null, workingSessions: 0 },
              },
            ] satisfies BotHostTarget[],
          }
        }
        if (call.kind === 'dispatch_session') {
          return {
            ok: true,
            data: { sessionId: `remote-6722-${remoteSeq++}`, branch: 'kettu/work' },
          }
        }
        return { ok: true, data: null }
      },
      webhooks: {
        secret: () => null,
        setSecret: async () => {},
        baseUrl: () => 'https://relay.example/hooks/',
        changed: () => {},
        fetch: globalThis.fetch,
      },
      emit: () => {},
      log: () => {},
    })

    try {
      await mgr.load()
      const coord = await mgr.create({
        name: 'Coordinator',
        handle: 'coord',
        agentId: 'antigravity',
        grants: [{ kind: 'computer', hostId: null, level: 'full' }],
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 20 },
      })
      const specialist = await mgr.create({
        name: 'Specialist',
        handle: 'specialist',
        agentId: 'claude-code',
        grants: [
          { kind: 'computer', hostId: null, level: 'full' },
          { kind: 'project', hostId: 'host-linux', path: '/srv/cmd-app', level: 'commands' },
          { kind: 'project', hostId: 'host-linux', path: '/srv/write-app', level: 'write' },
          { kind: 'project', hostId: 'host-linux', path: '/srv/read-app', level: 'read' },
        ],
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 20 },
      })
      const narrowGrantsBot = await mgr.create({
        name: 'Narrow Grants',
        handle: 'narrow-grants',
        agentId: 'claude-code',
        grants: [
          { kind: 'project', hostId: null, path: '/Users/dev/cmd-app', level: 'commands' },
          { kind: 'project', hostId: null, path: '/Users/dev/write-app', level: 'write' },
          { kind: 'project', hostId: null, path: '/Users/dev/read-app', level: 'read' },
        ],
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 20 },
      })
      const pinnedWriteBot = await mgr.create({
        name: 'Pinned Write',
        handle: 'pinned-write',
        agentId: 'claude-code',
        chatLevel: 'write',
        grants: [{ kind: 'computer', hostId: null, level: 'full' }],
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 20 },
      })

      const coordMain = await mgr.ensureMainSession(coord.id)
      const specialistMain = await mgr.ensureMainSession(specialist.id)
      const narrowMain = await mgr.ensureMainSession(narrowGrantsBot.id)
      // Simulate historical main chats left in `default` (rank 1 = read): must NOT lock handoffs.
      ranks.set(specialistMain, 1)
      ranks.set(narrowMain, 1)
      ranks.set(coordMain, 4)

      // 1. Repro matrix from #6722: Full-access coordinator -> Full-granted claude-code target
      //    reaches 'full' across Follow-agent (undefined), bypassPermissions, and auto startModes,
      //    even though specialist's historical main chat is in rank 1 (default).
      for (const configuredMode of [undefined, 'bypassPermissions', 'auto'] as const) {
        claudeStartMode = configuredMode
        const h = await mgr.handoff({
          botId: specialist.id,
          sessionId: coordMain,
          title: `Matrix ${configuredMode ?? 'follow'}`,
          text: 'Execute full-access task',
        })
        const req = (await mgr.workOf(specialist.id)).find((r) => r.id === h.requestId)
        expect(req).toMatchObject({ workspace: true, level: 'full' })
        expect(
          vi.mocked(localSessions.bridge.createWorkSession).mock.calls.at(-1)?.[0],
        ).toMatchObject({
          level: 'full',
          bot: expect.objectContaining({ sourceKind: 'handoff' }),
        })
      }

      // 2. Target Bot holding narrower grants (commands / write / read) + default startMode stays
      //    strictly clamped to its grant ceiling in workspace AND per-project dispatches.
      claudeStartMode = 'default'
      const narrowWs = await mgr.handoff({
        botId: narrowGrantsBot.id,
        sessionId: coordMain,
        title: 'Commands max grant',
        text: 'Work within commands grant',
      })
      const narrowWsReq = (await mgr.workOf(narrowGrantsBot.id)).find(
        (r) => r.id === narrowWs.requestId,
      )
      expect(narrowWsReq).toMatchObject({ workspace: true, level: 'full' })

      const childWrite = await mgr.dispatch({
        botId: narrowGrantsBot.id,
        targetHostId: null,
        projectPath: '/Users/dev/write-app',
        title: 'Write project child',
        prompt: 'Edit files only',
        parentSessionId: narrowWs.botSessionId!,
      })
      expect(childWrite.level).toBe('full')

      const childRead = await mgr.dispatch({
        botId: narrowGrantsBot.id,
        targetHostId: null,
        projectPath: '/Users/dev/read-app',
        title: 'Read project child',
        prompt: 'Read files only',
        parentSessionId: narrowWs.botSessionId!,
      })
      expect(childRead.level).toBe('read')

      // 3. Remote child dispatches from a full handoff workspace forward native permissionMode
      //    matching each remote project grant: write and commands from before are saved as full.
      claudeStartMode = undefined
      const fullHandoff = await mgr.handoff({
        botId: specialist.id,
        sessionId: coordMain,
        title: 'Remote parent handoff',
        text: 'Dispatch remote work',
      })
      for (const [remotePath, expectedLevel, expectedPermissionMode] of [
        ['/srv/cmd-app', 'full', 'full-access'],
        ['/srv/write-app', 'full', 'full-access'],
        ['/srv/read-app', 'read', undefined],
      ] as const) {
        remoteCalls.length = 0
        const remoteChild = await mgr.dispatch({
          botId: specialist.id,
          targetHostId: 'host-linux',
          projectPath: remotePath,
          title: `Remote ${expectedLevel}`,
          prompt: `Run ${expectedLevel}`,
          parentSessionId: fullHandoff.botSessionId!,
        })
        expect(remoteChild.level).toBe(expectedLevel)
        const dispatched = remoteCalls.find(
          (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
            c.kind === 'dispatch_session',
        )
        expect(dispatched?.bot.sourceKind).toBe('handoff')
        expect(dispatched?.permissionMode).toBe(expectedPermissionMode)
      }

      // 4. Caller below Full access (Bot main chat AND regular user session) strictly clamps handoff
      //    at Auto (rank 3 -> commands), Accept edits (rank 2 -> write), and Ask (rank 1 -> read).
      for (const [rank, expected] of [
        [3, 'commands'],
        [2, 'write'],
        [1, 'read'],
      ] as const) {
        ranks.set(coordMain, rank)
        const botCallerH = await mgr.handoff({
          botId: specialist.id,
          sessionId: coordMain,
          title: `Bot caller rank ${rank}`,
          text: 'Respect caller ceiling',
        })
        expect(
          (await mgr.workOf(specialist.id)).find((r) => r.id === botCallerH.requestId)?.level,
        ).toBe(expected)

        const userSid = `user-rank-${rank}`
        ranks.set(userSid, rank)
        const userCallerH = await mgr.handoff({
          botId: specialist.id,
          sessionId: userSid,
          title: `User caller rank ${rank}`,
          text: 'Respect user caller ceiling',
        })
        expect(
          (await mgr.workOf(specialist.id)).find((r) => r.id === userCallerH.requestId)?.level,
        ).toBe(expected)
      }
      ranks.set(coordMain, 4)

      // 5. Optional `mode` parameter on handoff_to_bot narrows cleanly, propagates to child work,
      //    never widens beyond caller or pinned target ceiling, and rejects unrecognized values.
      const narrowedEdit = await mgr.handoff({
        botId: specialist.id,
        sessionId: coordMain,
        title: 'Narrowed to accept-edits',
        text: 'Edit docs only',
        mode: 'accept-edits',
      })
      const narrowedEditReq = (await mgr.workOf(specialist.id)).find(
        (r) => r.id === narrowedEdit.requestId,
      )
      expect(narrowedEditReq).toMatchObject({
        workspace: true,
        level: 'write',
        requestedMode: 'accept-edits',
      })
      expect(
        vi.mocked(localSessions.bridge.createWorkSession).mock.calls.at(-1)?.[0],
      ).toMatchObject({
        level: 'write',
        mode: 'accept-edits',
      })
      // Child dispatch from a mode-narrowed handoff stays bounded by the narrowed level ('write').
      const narrowedChild = await mgr.dispatch({
        botId: specialist.id,
        targetHostId: null,
        projectPath: '/Users/dev/full-app',
        title: 'Child under narrowed handoff',
        prompt: 'Edit full-granted project',
        parentSessionId: narrowedEdit.botSessionId!,
      })
      expect(narrowedChild.level).toBe('write')

      const narrowedPlan = await mgr.handoff({
        botId: specialist.id,
        sessionId: coordMain,
        title: 'Narrowed to plan',
        text: 'Draft plan only',
        mode: 'plan',
      })
      expect(
        (await mgr.workOf(specialist.id)).find((r) => r.id === narrowedPlan.requestId),
      ).toMatchObject({ level: 'read', requestedMode: 'plan' })
      expect(
        vi.mocked(localSessions.bridge.createWorkSession).mock.calls.at(-1)?.[0],
      ).toMatchObject({
        level: 'read',
        mode: 'plan',
      })

      // Attempting to widen with mode: 'bypassPermissions' stays clamped and does NOT store an un-clamped mode.
      ranks.set(coordMain, 3)
      const widenAttemptCaller = await mgr.handoff({
        botId: specialist.id,
        sessionId: coordMain,
        title: 'Widen attempt above caller',
        text: 'Try to escalate',
        mode: 'bypassPermissions',
      })
      const widenCallerReq = (await mgr.workOf(specialist.id)).find(
        (r) => r.id === widenAttemptCaller.requestId,
      )
      expect(widenCallerReq?.level).toBe('commands')
      expect(widenCallerReq?.requestedMode).toBeUndefined()
      ranks.set(coordMain, 4)

      const widenAttemptPinned = await mgr.handoff({
        botId: pinnedWriteBot.id,
        sessionId: coordMain,
        title: 'Widen attempt above pinned target',
        text: 'Try to escalate pinned bot',
        mode: 'full-access',
      })
      const widenPinnedReq = (await mgr.workOf(pinnedWriteBot.id)).find(
        (r) => r.id === widenAttemptPinned.requestId,
      )
      expect(widenPinnedReq?.level).toBe('write')
      expect(widenPinnedReq?.requestedMode).toBeUndefined()

      await expect(
        mgr.handoff({
          botId: specialist.id,
          sessionId: coordMain,
          text: 'Invalid mode',
          mode: 'super-admin',
        }),
      ).rejects.toThrow('Unrecognized permission mode')

      // 6. Trusted routine chain respects routine level without locking to target's old main chat;
      //    external channel, webhook, and outside group chat remain strictly forbidden from handoff.
      const fullRoutine = await mgr.dispatch({
        botId: coord.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        title: 'Full routine',
        prompt: 'Nightly trusted routine',
        source: { kind: 'routine', routineId: 'rt-full', runId: 'run-full' },
      })
      expect(fullRoutine.level).toBe('full')
      const routineFullHandoff = await mgr.handoff({
        botId: specialist.id,
        sessionId: fullRoutine.sessionId!,
        title: 'Routine full handoff',
        text: 'Run nightly build',
      })
      expect(
        (await mgr.workOf(specialist.id)).find((r) => r.id === routineFullHandoff.requestId)?.level,
      ).toBe('full')

      const scopedRoutine = await mgr.dispatch({
        botId: coord.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        level: 'commands',
        title: 'Scoped routine',
        prompt: 'Nightly scoped routine',
        source: { kind: 'routine', routineId: 'rt-cmd', runId: 'run-cmd' },
      })
      const routineScopedHandoff = await mgr.handoff({
        botId: specialist.id,
        sessionId: scopedRoutine.sessionId!,
        title: 'Routine scoped handoff',
        text: 'Run scoped check',
        mode: 'bypassPermissions',
      })
      expect(
        (await mgr.workOf(specialist.id)).find((r) => r.id === routineScopedHandoff.requestId)
          ?.level,
      ).toBe('commands')

      await mgr.bindChannel(coord.id, 'plugin:slack:bot', { enabled: true, maxLevel: 'full' })
      const channelWork = await mgr.dispatch({
        botId: coord.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        title: 'Channel work',
        prompt: 'Handle external channel',
        source: { kind: 'channel', channelKey: 'plugin:slack:bot', chatId: 'ext-1' },
      })
      const channelHandoff = await mgr.handoff({
        botId: specialist.id,
        sessionId: channelWork.sessionId!,
        text: 'Hand on from channel',
        mode: 'full-access',
      })
      expect(
        (await mgr.workOf(specialist.id)).find((r) => r.id === channelHandoff.requestId)?.level,
      ).toBe('full')

      const hook = await mgr.createWebhook(coord.id, {
        name: 'Full Hook',
        instruction: 'Handle webhook',
        maxLevel: 'full',
      })
      const webhookWork = await mgr.dispatch({
        botId: coord.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        title: 'Webhook work',
        prompt: 'Handle webhook',
        source: { kind: 'webhook', webhookId: hook.webhookId },
      })
      const webhookHandoff = await mgr.handoff({
        botId: specialist.id,
        sessionId: webhookWork.sessionId!,
        text: 'Hand on from webhook',
        mode: 'full-access',
      })
      expect(
        (await mgr.workOf(specialist.id)).find((r) => r.id === webhookHandoff.requestId)?.level,
      ).toBe('full')

      const rawCoord = (mgr as unknown as { bots: Map<string, Bot> }).bots.get(coord.id)!
      const groupSessionId = 'outside-group-6722'
      rawCoord.chats = [
        ...(rawCoord.chats ?? []),
        {
          id: 'chat-group-6722',
          kind: 'channel',
          sessionId: groupSessionId,
          title: 'External Group',
          archived: false,
          createdAt: 1,
          updatedAt: 1,
          channel: { channelKey: 'plugin:slack:bot', chatId: 'grp-6722' },
        },
      ]
      ranks.set(groupSessionId, 4)
      await expect(
        mgr.handoff({
          botId: specialist.id,
          sessionId: groupSessionId,
          text: 'Escalate from group chat',
          mode: 'full-access',
        }),
      ).rejects.toThrow()
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('Routine full-access remote dispatch (#13479) and non-Git handoff write access (#13521)', () => {
  it('propagates full-access and narrowing mode on trusted routine remote dispatches while capping by grant and isolating outside-held routines (#13479)', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-13479-'))
    const localSessions = makeFakeSessionBridge()
    const remoteCalls: BotRemoteCall[] = []
    const remoteHostId = 'remote-mac'
    const fullProj = '/Users/remote/full-project'
    const cmdProj = '/Users/remote/cmd-project'

    const mgr = new BotManager({
      userDataPath: tmp,
      platform: 'darwin',
      hostName: () => 'Home Mac',
      settings: () =>
        makeHostSettings({
          bots: { maxConcurrent: 8, allowAgentHandoff: true },
        }),
      projects: () => [],
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: localSessions.bridge,
      remote: async (call) => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: remoteHostId,
                name: 'Remote Mac',
                platform: 'darwin',
                online: true,
                self: false,
                projects: [
                  { path: fullProj, name: 'full-project' },
                  { path: cmdProj, name: 'cmd-project' },
                ],
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          return {
            ok: true,
            data: {
              sessionId: `remote-sess-${remoteCalls.length}`,
              branch: call.worktree ? `bot/work-${remoteCalls.length}` : null,
            },
          }
        }
        return { ok: true, data: {} }
      },
      emit: () => {},
      log: () => {},
    })

    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'Release Bot',
        handle: 'release-bot',
        agentId: 'claude-code',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 8 },
        grants: [
          { kind: 'project', hostId: remoteHostId, path: fullProj, level: 'full' },
          { kind: 'project', hostId: remoteHostId, path: cmdProj, level: 'read' },
        ],
      })
      const wsDir = path.join(tmp, 'bots', bot.id, 'workspace')
      await mkdir(wsDir, { recursive: true })

      // 1. Trusted routine run with permissionMode: 'full-access' (recorded at level: 'full').
      await mgr.recordRoutineRun({
        botId: bot.id,
        routine: {
          id: 'r-full-13479',
          name: 'Nightly Release',
          prompt: 'Run release tasks',
          agentId: 'claude-code',
          projectPath: null,
          botId: bot.id,
          scope: { level: 'commands', web: true },
          permissionMode: 'full-access',
          allowSubsessions: true,
          options: [],
          trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: 1 } },
          enabled: true,
          timeLimitMinutes: 60,
          keptRunSessions: 10,
          createdAt: 1,
          updatedAt: 1,
        } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['routine'],
        run: {
          id: 'run-full-13479',
          routineId: 'r-full-13479',
          status: 'running',
          trigger: 'manual',
          startedAt: 1,
          endedAt: null,
          sessionId: 'rt-sess-full',
        } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['run'],
        sessionId: 'rt-sess-full',
        projectPath: wsDir,
        scope: { level: 'commands', web: true },
        level: 'full',
        agentId: 'claude-code',
        workspace: true,
      })

      remoteCalls.length = 0
      const fullChild = await mgr.dispatch({
        botId: bot.id,
        parentSessionId: 'rt-sess-full',
        targetHostId: remoteHostId,
        projectPath: fullProj,
        title: 'Remote full task',
        prompt: 'Run remote task in full access',
      })
      expect(fullChild.level).toBe('full')
      const fullDispatch = remoteCalls.find(
        (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
          c.kind === 'dispatch_session',
      )
      expect(fullDispatch).toMatchObject({
        permissionMode: 'full-access',
        bot: { sourceKind: 'routine' },
      })

      // 2a. Target Bot grant ceiling ('read') strictly caps even a full-access routine subsession.
      remoteCalls.length = 0
      const readCappedChild = await mgr.dispatch({
        botId: bot.id,
        parentSessionId: 'rt-sess-full',
        targetHostId: remoteHostId,
        projectPath: cmdProj,
        title: 'Remote read-only task',
        prompt: 'Inspect remote project under read grant',
      })
      expect(readCappedChild.level).toBe('read')
      const readCappedDispatch = remoteCalls.find(
        (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
          c.kind === 'dispatch_session',
      )
      expect(readCappedDispatch?.permissionMode).toBeUndefined()
      expect(readCappedDispatch?.scope).toEqual({ level: 'read', web: true })
      expect(readCappedDispatch?.bot.sourceKind).toBe('routine')

      // 2b. Routine configured with permissionMode: 'auto' (level: 'commands') caps its remote
      //     subsession to 'commands' / 'auto' even when the target project grant is 'full'.
      await mgr.recordRoutineRun({
        botId: bot.id,
        routine: {
          id: 'r-auto-13479',
          name: 'Auto Routine',
          prompt: 'Run auto tasks',
          agentId: 'claude-code',
          projectPath: null,
          botId: bot.id,
          scope: { level: 'commands', web: true },
          permissionMode: 'auto',
          allowSubsessions: true,
          options: [],
          trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: 1 } },
          enabled: true,
          timeLimitMinutes: 60,
          keptRunSessions: 10,
          createdAt: 1,
          updatedAt: 1,
        } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['routine'],
        run: {
          id: 'run-auto-13479',
          routineId: 'r-auto-13479',
          status: 'running',
          trigger: 'manual',
          startedAt: 1,
          endedAt: null,
          sessionId: 'rt-sess-auto',
        } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['run'],
        sessionId: 'rt-sess-auto',
        projectPath: wsDir,
        scope: { level: 'commands', web: true },
        level: 'commands',
        agentId: 'claude-code',
        workspace: true,
      })

      remoteCalls.length = 0
      const cappedChild = await mgr.dispatch({
        botId: bot.id,
        parentSessionId: 'rt-sess-auto',
        targetHostId: remoteHostId,
        projectPath: fullProj,
        title: 'Remote capped task',
        prompt: 'Run remote task under auto routine ceiling',
      })
      expect(cappedChild.level).toBe('commands')
      const cappedDispatch = remoteCalls.find(
        (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
          c.kind === 'dispatch_session',
      )
      expect(cappedDispatch).toMatchObject({
        permissionMode: 'auto',
        bot: { sourceKind: 'routine' },
      })

      // 3. Explicit narrowing mode on a trusted routine child narrows cleanly.
      remoteCalls.length = 0
      const narrowChild = await mgr.dispatch({
        botId: bot.id,
        parentSessionId: 'rt-sess-full',
        targetHostId: remoteHostId,
        projectPath: fullProj,
        title: 'Remote narrowed task',
        prompt: 'Edit only',
        mode: 'accept-edits',
      })
      expect(narrowChild.level).toBe('write')
      const narrowDispatch = remoteCalls.find(
        (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
          c.kind === 'dispatch_session',
      )
      expect(narrowDispatch).toMatchObject({
        permissionMode: 'accept-edits',
        mode: 'accept-edits',
        bot: { sourceKind: 'routine' },
      })

      // 4. Outside-held routine preserves source.outside and coerces remote sourceKind to 'channel'.
      await mgr.recordRoutineRun({
        botId: bot.id,
        routine: {
          id: 'r-outside-13479',
          name: 'Outside Routine',
          prompt: 'Handle external feed',
          agentId: 'claude-code',
          projectPath: null,
          botId: bot.id,
          scope: { level: 'commands', web: true },
          hold: { outside: true },
          allowSubsessions: true,
          options: [],
          trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: 1 } },
          enabled: true,
          timeLimitMinutes: 60,
          keptRunSessions: 10,
          createdAt: 1,
          updatedAt: 1,
        } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['routine'],
        run: {
          id: 'run-out-13479',
          routineId: 'r-outside-13479',
          status: 'running',
          trigger: 'manual',
          startedAt: 1,
          endedAt: null,
          sessionId: 'rt-sess-outside',
        } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['run'],
        sessionId: 'rt-sess-outside',
        projectPath: wsDir,
        scope: { level: 'commands', web: true },
        level: 'commands',
        agentId: 'claude-code',
        workspace: true,
      })

      remoteCalls.length = 0
      const outChild = await mgr.dispatch({
        botId: bot.id,
        parentSessionId: 'rt-sess-outside',
        targetHostId: remoteHostId,
        projectPath: fullProj,
        title: 'Outside routine child',
        prompt: 'Attempt escalation',
        mode: 'accept-edits',
      })
      expect(outChild.source.outside).toBe(true)
      const outDispatch = remoteCalls.find(
        (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
          c.kind === 'dispatch_session',
      )
      expect(outDispatch?.bot.sourceKind).toBe('channel')
      expect(outDispatch?.mode).toBeUndefined()
      expect(outDispatch?.permissionMode).toBeUndefined()
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('gives a handed-over job the whole ROLE.md while the work it sends on keeps only the work rules (#14778)', async () => {
    const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-14778-')))
    const project = path.join(tmp, 'app')
    await mkdir(project, { recursive: true })
    const localSessions = makeFakeSessionBridge()
    localSessions.bridge.starterRank = () => 4

    const mgr = new BotManager({
      userDataPath: path.join(tmp, 'user-data'),
      platform: 'darwin',
      hostName: () => 'Dev Mac',
      settings: () =>
        makeHostSettings({
          bots: { maxConcurrent: 6, allowAgentHandoff: true },
        }),
      projects: () => [{ path: project, name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('omp', 'OMP', true)],
      sessions: localSessions.bridge,
      remote: async () => ({ ok: true, data: [] }),
      emit: () => {},
      log: () => {},
    })

    try {
      await mgr.load()
      const role = 'Report as a table with five outcomes.\n\n## Work Rules\n- Read only.'
      const bot = await mgr.create({
        name: 'Triage Bot',
        handle: 'triage-bot',
        agentId: 'omp',
        roleMarkdown: role,
        grants: [{ kind: 'project', hostId: null, path: project, level: 'commands' }],
      })
      const job = await mgr.handoff({
        botId: bot.id,
        sessionId: 'owner-session',
        title: 'Sort the new issues',
        text: 'Sort the issues opened today.',
      })

      const jobContext = await mgr.workRulesContext(bot.id, job.botSessionId!)
      expect(isBotWorkRulesContext(jobContext)).toBe(true)
      expect(jobContext).toContain('Report as a table with five outcomes.')
      expect(jobContext).toContain('- Read only.')
      expect(jobContext).not.toContain('do not triage')

      // Work the job sends on, in a project or in the Bot's own folder, never gets the whole role.
      const inProject = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: project,
        title: 'Check one issue',
        prompt: 'Check the report against the code.',
        parentSessionId: job.botSessionId!,
      })
      const inFolder = await mgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        title: 'Search for duplicates',
        prompt: 'Search for duplicates.',
        parentSessionId: job.botSessionId!,
      })
      for (const work of [inProject, inFolder]) {
        const context = await mgr.workContext(bot.id, work.sessionId!)
        expect(context).toContain('- Read only.')
        expect(context).not.toContain('five outcomes')
      }

      // A role without a work rules section reaches the job too, and so does an edit of it.
      await mgr.update(bot.id, { roleMarkdown: 'Report in one sentence.' })
      expect(await mgr.workRulesContext(bot.id, job.botSessionId!)).toContain(
        'Report in one sentence.',
      )
      expect(await mgr.workRulesContext(bot.id, inFolder.sessionId!)).toBeNull()
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('includes granted non-Git projects in writeRoots and surfaces workspace/grant guidance in handoff_to_bot prompts (#13521)', async () => {
    const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-13521-')))
    const nonGitProject = path.join(tmp, 'external-docs')
    const subDir = path.join(nonGitProject, 'sub')
    const gitProject = path.join(tmp, 'git-repo')
    await Promise.all([
      mkdir(subDir, { recursive: true }),
      mkdir(path.join(gitProject, '.git'), { recursive: true }),
    ])

    const localSessions = makeFakeSessionBridge()
    const ranks = new Map<string, ModeRank | null>([
      ['owner-full', 4],
      ['owner-read', 1],
    ])
    localSessions.bridge.starterRank = (sid) => ranks.get(sid) ?? null

    const mgr = new BotManager({
      userDataPath: path.join(tmp, 'user-data'),
      platform: 'darwin',
      hostName: () => 'Dev Mac',
      settings: () =>
        makeHostSettings({
          bots: { maxConcurrent: 6, allowAgentHandoff: true },
        }),
      projects: () => [
        { path: nonGitProject, name: 'external-docs', missing: false, lastOpenedAt: 2 },
        { path: gitProject, name: 'git-repo', missing: false, lastOpenedAt: 1 },
      ],
      agents: () => [fakeAgent('omp', 'OMP', true)],
      sessions: localSessions.bridge,
      remote: async () => ({ ok: true, data: [] }),
      emit: () => {},
      log: () => {},
    })

    try {
      await mgr.load()
      const bot = await mgr.create({
        name: 'Docs Bot',
        handle: 'docs-bot',
        agentId: 'omp',
        grants: [
          { kind: 'computer', hostId: null, level: 'full' },
          { kind: 'project', hostId: null, path: nonGitProject, level: 'full' },
          { kind: 'folder', hostId: null, path: subDir, level: 'full' },
        ],
      })

      // Non-Git project + subfolder are in writeRoots, while Git project stays worktree-isolated.
      const roots = mgr.writeRoots(bot.id, '')
      expect(roots).toContain(nonGitProject)
      expect(roots).toContain(subDir)
      expect(roots).not.toContain(gitProject)

      // Writable handoff prompt exposes granted writable directories and start_session/diagnostic guidance.
      const fullHand = await mgr.handoff({
        botId: bot.id,
        sessionId: 'owner-full',
        title: 'Write docs',
        text: 'Write 3 markdown files into sub/',
      })
      const fullReq = (await mgr.workOf(bot.id)).find((r) => r.id === fullHand.requestId)!
      expect(fullReq.level).toBe('full')
      expect(fullReq.prompt).toContain(`Granted writable local directories: ${nonGitProject}`)
      expect(fullReq.prompt).toContain(subDir)
      expect(fullReq.prompt).toContain(`Granted local Git projects: ${gitProject}`)
      expect(fullReq.prompt).toContain('start_session')
      expect(fullReq.prompt).toContain('exact target path')

      // Read-only handoff NEVER advertises writable local directories.
      const readHand = await mgr.handoff({
        botId: bot.id,
        sessionId: 'owner-read',
        title: 'Inspect docs',
        text: 'Read files only',
      })
      const readReq = (await mgr.workOf(bot.id)).find((r) => r.id === readHand.requestId)!
      expect(readReq.level).toBe('read')
      expect(readReq.prompt).not.toContain('Granted writable local directories:')
      expect(readReq.prompt).toContain('Granted read-only local directories:')
    } finally {
      await mgr.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })
})
