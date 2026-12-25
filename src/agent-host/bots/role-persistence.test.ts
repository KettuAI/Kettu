// 验证 Bot 的 bot.json 与 ROLE.md 解耦落盘、磁盘新鲜度刷新及外部编辑冲突保护（#4639）。

import { mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, HostEvent } from '@shared/agent-host'
import { DEFAULT_BOT_LIMITS, type BotChangeOutcome } from '@shared/bots'
import type { HostSyncBotPersonaItem } from '@shared/config-sync-bridge'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { HostError } from '../errors'
import { BotManager } from './manager'
import type { BotSessionBridge } from './manager-deps'
import { BotRoleConflictError, BotStorage, hashRoleMarkdown } from './storage'
import { BotTools, UPDATE_BOT, type BotAnswer, type BotAsk } from './tools'

function hostSettings(): HostSettings {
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

function claudeCode(): AgentStatus {
  return {
    id: 'claude-code',
    name: 'Claude Code',
    harnessId: 'claude-code',
    harnessName: 'Claude Code',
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
    launchCommand: 'claude',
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

describe('Bot ROLE.md 解耦落盘与外部编辑冲突保护 (#4639)', () => {
  let dir: string
  let manager: BotManager
  let events: HostEvent[]
  let warnings: string[]
  let dirtySessions: string[]

  function roleFileOf(botId: string): string {
    return path.join(dir, 'bots', botId, 'ROLE.md')
  }

  function botJsonOf(botId: string): string {
    return path.join(dir, 'bots', botId, 'bot.json')
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-role-guard-'))
    events = []
    warnings = []
    dirtySessions = []
    let seq = 1
    const sessions: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: `main-${seq++}` })),
      createWorkSession: vi.fn(async () => ({ sessionId: `work-${seq++}`, branch: null })),
      sendMessage: vi.fn(async () => {}),
      readLatestReply: vi.fn(async () => 'ok'),
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      countBotWorkSessions: () => 0,
      isSessionRunning: () => false,
      upsertReceiptJob: vi.fn(),
      addHandoffEntry: vi.fn(() => `handoff-${seq++}`),
      updateHandoffEntry: vi.fn(),
      addBotEvent: vi.fn(),
      markBotContextDirty: vi.fn((sessionId: string) => {
        dirtySessions.push(sessionId)
      }),
    }
    manager = new BotManager({
      userDataPath: dir,
      platform: process.platform,
      hostName: () => 'Test Mac',
      agents: () => [claudeCode()],
      settings: hostSettings,
      projects: () => [],
      sessions,
      emit: (event) => {
        events.push(event)
      },
      log: (level, message) => {
        if (level === 'warn') warnings.push(message)
      },
    })
    await manager.load()
  })

  afterEach(async () => {
    await manager.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  it('仅修改 description、notify、paused 等非角色字段时绝不触碰或重写 ROLE.md', async () => {
    const bot = await manager.create({
      name: 'Dev Bot',
      handle: 'dev',
      agentId: 'claude-code',
      description: '初始简介',
      roleMarkdown: '# 初始职责\n只读审查。',
    })
    const rolePath = roleFileOf(bot.id)
    const beforeStat = await stat(rolePath, { bigint: true })

    await new Promise((r) => setTimeout(r, 15))
    await manager.update(bot.id, { description: '更新后的简介' })
    await manager.update(bot.id, { notify: { done: false } })
    await manager.setPaused(bot.id, true)
    await manager.dismissIdle([bot.id])

    const afterStat = await stat(rolePath, { bigint: true })
    expect(afterStat.mtimeNs).toBe(beforeStat.mtimeNs)
    expect(afterStat.ino).toBe(beforeStat.ino)
    expect(await readFile(rolePath, 'utf8')).toBe('# 初始职责\n只读审查。')

    // 即便外部在内存未刷新的情况下修改了 ROLE.md，后续非角色字段更新也绝不会覆盖外部编辑
    const externalRole = '# 外部手改职责\n新增了第 4 节规则。'
    await writeFile(rolePath, externalRole, 'utf8')
    const externalStat = await stat(rolePath, { bigint: true })

    await new Promise((r) => setTimeout(r, 15))
    const updated = await manager.update(bot.id, { description: '再次改简介' })

    const preservedStat = await stat(rolePath, { bigint: true })
    expect(preservedStat.mtimeNs).toBe(externalStat.mtimeNs)
    expect(preservedStat.ino).toBe(externalStat.ino)
    expect(await readFile(rolePath, 'utf8')).toBe(externalRole)
    expect(updated.description).toBe('再次改简介')
    expect(updated.roleMarkdown).toBe(externalRole)
    expect(updated.roleHash).toBe(hashRoleMarkdown(externalRole))
  })

  it('外部编辑或删除 ROLE.md 后，get/list/preamble/export/sync 导出均读取磁盘最新内容并标记对话上下文失效', async () => {
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      roleMarkdown: 'AAAA',
    })
    // 开启主对话以验证 markBotContextDirty
    const mainSessionId = await manager.ensureMainSession(bot.id)
    const rolePath = roleFileOf(bot.id)
    dirtySessions = []

    // 1. 紧接写入后的同字节长度原地修改（验证粗粒度时钟保护窗口不会漏检）
    await writeFile(rolePath, 'BBBB', 'utf8')
    const sameLenView = await manager.get(bot.id)
    expect(sameLenView.roleMarkdown).toBe('BBBB')
    expect(sameLenView.roleHash).toBe(hashRoleMarkdown('BBBB'))
    expect(dirtySessions).toContain(mainSessionId)

    // 2. 超过保护窗口后由外部修改内容，验证基于 stat 的新鲜度刷新
    await new Promise((r) => setTimeout(r, 70))
    dirtySessions = []
    const externalV2 = '# 最新角色\n已由外部编辑器补充。'
    await writeFile(rolePath, externalV2, 'utf8')

    const listed = (await manager.list()).bots.find((b) => b.id === bot.id)!
    expect(listed.roleMarkdown).toBe(externalV2)
    expect(listed.roleHash).toBe(hashRoleMarkdown(externalV2))
    expect(dirtySessions).toContain(mainSessionId)

    const preamble = await manager.mainContextPreamble(bot.id, mainSessionId)
    expect(preamble).toContain(externalV2)

    const exported = await manager.export(bot.id)
    const zip = await JSZip.loadAsync(exported.bytes)
    expect(await zip.file('ROLE.md')!.async('string')).toBe(externalV2)

    const syncSnap = await manager.exportPersonasForSync()
    expect(syncSnap.find((s) => s.bot.id === bot.id)?.roleMarkdown).toBe(externalV2)

    // 3. 外部删除 ROLE.md 后刷新为空串
    await unlink(rolePath)
    const afterDelete = await manager.get(bot.id)
    expect(afterDelete.roleMarkdown).toBe('')
    expect(afterDelete.roleHash).toBe(hashRoleMarkdown(''))
  })

  it('基于旧内存缓存写回 ROLE.md 时检出冲突、拒绝覆盖且不半截写 bot.json，刷新后可正常保存', async () => {
    const bot = await manager.create({
      name: 'Review Bot',
      handle: 'review',
      agentId: 'claude-code',
      description: '旧简介',
      roleMarkdown: '# V1\n旧规则',
    })
    const rolePath = roleFileOf(bot.id)
    const externalV2 = '# V2\n外部编辑器刚补充的重要规则'
    await writeFile(rolePath, externalV2, 'utf8')

    events = []
    warnings = []
    // 未显式传 expectedRoleHash：按内存缓存旧快照校验，检出与磁盘 V2 冲突
    let caught: unknown = null
    try {
      await manager.update(bot.id, {
        description: '不应落盘的简介',
        roleMarkdown: '# V3\n基于旧缓存写的版本',
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HostError)
    expect((caught as HostError).code).toBe('conflict')
    expect((caught as HostError).data).toMatchObject({ reason: 'role_conflict' })
    expect(
      warnings.some((w) => w.includes('Refused to overwrite externally modified ROLE.md')),
    ).toBe(true)

    // 磁盘 ROLE.md 保留外部编辑，bot.json 也保持旧 description 未半截落盘
    expect(await readFile(rolePath, 'utf8')).toBe(externalV2)
    const diskConfig = JSON.parse(await readFile(botJsonOf(bot.id), 'utf8')) as {
      description: string
    }
    expect(diskConfig.description).toBe('旧简介')

    // 冲突处理已自动刷新内存缓存并推送最新 BotView 给客户端
    const latestEvent = [...events].reverse().find((e) => e.type === 'bot.changed')
    expect(latestEvent?.type === 'bot.changed' && latestEvent.bot.roleMarkdown).toBe(externalV2)

    // 再次基于最新状态保存应成功落盘
    const merged = '# V2 + V3\n合并后的完整规则'
    const saved = await manager.update(bot.id, {
      description: '新简介',
      roleMarkdown: merged,
    })
    expect(saved.roleMarkdown).toBe(merged)
    expect(saved.description).toBe('新简介')
    expect(await readFile(rolePath, 'utf8')).toBe(merged)
  })

  it('显式携带过期 expectedRoleHash 写回时，即便内存缓存已被读取刷新也必须拒绝覆盖', async () => {
    const bot = await manager.create({
      name: 'Docs Bot',
      handle: 'docs',
      agentId: 'claude-code',
      roleMarkdown: '# V1',
    })
    const staleHash = bot.roleHash!
    const rolePath = roleFileOf(bot.id)
    const externalV2 = '# V2 外部修改'
    await writeFile(rolePath, externalV2, 'utf8')

    // 先触发读取，使 BotManager 内存缓存刷新到 V2
    const fresh = await manager.get(bot.id)
    expect(fresh.roleMarkdown).toBe(externalV2)
    expect(fresh.roleHash).not.toBe(staleHash)

    // 旧 UI / 过期快照携 staleHash 写回仍应被拦截
    await expect(
      manager.update(bot.id, {
        roleMarkdown: '# V3 旧表单写回',
        expectedRoleHash: staleHash,
      }),
    ).rejects.toMatchObject({
      code: 'conflict',
      data: { reason: 'role_conflict' },
    })
    expect(await readFile(rolePath, 'utf8')).toBe(externalV2)

    // 携带最新 roleHash 写回则成功
    const saved = await manager.update(bot.id, {
      roleMarkdown: '# V3 基于最新快照写回',
      expectedRoleHash: fresh.roleHash,
    })
    expect(saved.roleMarkdown).toBe('# V3 基于最新快照写回')
    expect(await readFile(rolePath, 'utf8')).toBe('# V3 基于最新快照写回')
  })

  it('keeps a description through every role change, and drafts one only where none was written (#9965)', async () => {
    const role = 'Compiles the daily report.\n\nOnly checked facts.'
    const bot = await manager.create({
      name: 'Reporter',
      handle: 'reporter',
      agentId: 'claude-code',
      description: 'Ask it for reports',
      roleMarkdown: role,
    })
    const description = async () => (await manager.get(bot.id)).description
    for (const roleMarkdown of [
      `# Reporter\n\n${role}`,
      `# Reporter\n\n${role}\nMore.`,
      'Other work.',
    ]) {
      await manager.update(bot.id, { roleMarkdown })
      expect(await description()).toBe('Ask it for reports')
    }
    await manager.update(bot.id, { description: 'Daily reports' })
    expect((await manager.get(bot.id)).roleMarkdown).toBe('Other work.')

    // Emptied on purpose, it stays empty, also once read back from disk.
    await manager.update(bot.id, { description: '' })
    await manager.update(bot.id, { roleMarkdown: role })
    expect(await description()).toBe('')
    expect(JSON.parse(await readFile(botJsonOf(bot.id), 'utf8'))).toMatchObject({
      description: '',
      descriptionCleared: true,
    })
    const [stored] = await new BotStorage(dir, () => {}).loadAllBots()
    expect(stored?.bot.descriptionCleared).toBe(true)

    const drafted = await manager.create({
      name: 'Drafted',
      handle: 'drafted',
      agentId: 'claude-code',
      roleMarkdown: '\n# Drafted\n\n- Tags v1.2 builds. Then rests.',
    })
    expect(drafted.description).toBe('Tags v1.2 builds.')
    const bare = await manager.create({ name: 'Bare', handle: 'bare', agentId: 'claude-code' })
    expect(bare.description).toBe('')
    await manager.update(bare.id, { roleMarkdown: '## Role\n\n负责汇总日报和周报。其余不管。' })
    expect((await manager.get(bare.id)).description).toBe('负责汇总日报和周报。')
  })

  it('传入与磁盘完全一致的 roleMarkdown 时跳过重写 ROLE.md 并保持原 mtime 与 roleChangedAt', async () => {
    const bot = await manager.create({
      name: 'Quiet Bot',
      handle: 'quiet',
      agentId: 'claude-code',
      roleMarkdown: '# 稳定角色',
    })
    const rolePath = roleFileOf(bot.id)
    const beforeStat = await stat(rolePath, { bigint: true })

    await new Promise((r) => setTimeout(r, 15))
    const updated = await manager.update(bot.id, {
      description: '仅改简介但重复传相同角色',
      roleMarkdown: '# 稳定角色',
      expectedRoleHash: bot.roleHash,
    })

    const afterStat = await stat(rolePath, { bigint: true })
    expect(afterStat.mtimeNs).toBe(beforeStat.mtimeNs)
    expect(afterStat.ino).toBe(beforeStat.ino)
    expect(updated.roleChangedAt).toBe(bot.roleChangedAt)
  })

  it('update_bot 审批卡等待期间外部编辑 ROLE.md 时，确认落盘触发 role_conflict 且不覆盖磁盘', async () => {
    const bot = await manager.create({
      name: 'Self Bot',
      handle: 'selfbot',
      agentId: 'claude-code',
      roleMarkdown: '# V1 初始职责',
    })
    const rolePath = roleFileOf(bot.id)

    const asks: BotAsk[] = []
    const settled: BotChangeOutcome[] = []
    let resolveAnswer!: (answer: BotAnswer) => void

    const tools = new BotTools({
      list: () => manager.list(),
      get: (id) => manager.get(id),
      findByHandle: async (handle) => {
        const found = manager.findByHandle(handle)
        return found ? manager.get(found.id) : null
      },
      create: (draft) => manager.create(draft),
      update: (id, changes) => manager.update(id, changes),
      checkCreate: (draft) => manager.checkCreate(draft),
      checkUpdate: (id, changes) => manager.checkUpdate(id, changes),
      delete: (id) => manager.delete(id),
      workOf: (id) => manager.workOf(id),
      handoff: (params) => manager.handoff(params),
      countSessions: (id) => manager.countSessions(id),
      allowAgentHandoff: () => true,
      botIdOfSession: () => bot.id,
      sessionAgent: () => 'claude-code',
      agents: () => [claudeCode()],
      ask: (_sessionId, ask) => {
        asks.push(ask)
        return {
          entryId: 'entry-role-1',
          answer: new Promise<BotAnswer>((resolve) => {
            resolveAnswer = resolve
          }),
        }
      },
      settle: (_sessionId, _entryId, outcome) => {
        settled.push(outcome)
      },
    })

    const callPromise = tools.call({ sessionId: 'main-1', project: dir }, UPDATE_BOT, {
      bot: '@selfbot',
      roleMarkdown: '# V2 Bot 提议的新职责',
    })

    await expect.poll(() => asks).toHaveLength(1)
    // 附带 expectedRoleHash 后仍应识别为纯角色修改卡片（role_edit）
    expect(asks[0]?.action).toBe('role_edit')

    // 审批卡等待用户点同意期间，用户在外部编辑器直接修改了 ROLE.md，且中间发生过读取刷新
    const externalEdit = '# V2 外部手动编辑的职责'
    await writeFile(rolePath, externalEdit, 'utf8')
    await manager.get(bot.id)

    // 用户点击同意审批卡
    resolveAnswer({ decision: 'confirm' })
    const result = await callPromise

    expect(result.isError).toBe(true)
    expect(settled).toHaveLength(1)
    expect(settled[0]).toMatchObject({ kind: 'failed', reason: 'role_conflict' })
    expect(await readFile(rolePath, 'utf8')).toBe(externalEdit)
  })

  it('syncUpsertPersona 在角色未变时不重写 ROLE.md，在检测到本机外部编辑时保留磁盘文件并返回告警', async () => {
    const bot = await manager.create({
      name: 'Sync Bot',
      handle: 'syncbot',
      agentId: 'claude-code',
      description: '旧简介',
      roleMarkdown: '# V1',
    })
    const rolePath = roleFileOf(bot.id)
    const beforeStat = await stat(rolePath, { bigint: true })

    await new Promise((r) => setTimeout(r, 15))
    const basePersona: HostSyncBotPersonaItem = {
      kind: 'bot_persona',
      id: bot.id,
      name: 'Sync Bot',
      handle: 'syncbot',
      description: '同步更新简介',
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
      agentId: 'claude-code',
      model: null,
      effort: null,
      roleMarkdown: '# V1',
      limits: { ...DEFAULT_BOT_LIMITS },
    }
    const unchangedRes = await manager.syncUpsertPersona(basePersona)
    expect(unchangedRes).toEqual({ status: 'updated' })
    const afterUnchangedStat = await stat(rolePath, { bigint: true })
    expect(afterUnchangedStat.mtimeNs).toBe(beforeStat.mtimeNs)
    expect(afterUnchangedStat.ino).toBe(beforeStat.ino)

    // 本机磁盘发生外部编辑后，远端同步旧角色文本时保留本机外部编辑并给出告警
    const localEdit = '# 本机外部手工修订'
    await writeFile(rolePath, localEdit, 'utf8')
    const conflictRes = await manager.syncUpsertPersona({
      ...basePersona,
      description: '二次同步简介',
      roleMarkdown: '# V1',
    })
    expect(conflictRes.status).toBe('updated')
    expect(conflictRes.warning).toContain('Preserved locally modified ROLE.md')
    expect(await readFile(rolePath, 'utf8')).toBe(localEdit)
    expect((await manager.get(bot.id)).description).toBe('二次同步简介')
  })

  it('BotStorage.saveRole 底层直接校验 expectedHash，不一致时抛出 BotRoleConflictError 且不覆盖磁盘', async () => {
    const storageLogs: string[] = []
    const storage = new BotStorage(dir, (level, message) => {
      if (level === 'warn') storageLogs.push(message)
    })
    const botId = 'bot-storage1234'
    const first = await storage.saveRole(botId, '# First')
    await writeFile(storage.roleFilePath(botId), '# External', 'utf8')

    await expect(
      storage.saveRole(botId, '# Stale', { expectedHash: first.hash }),
    ).rejects.toBeInstanceOf(BotRoleConflictError)
    expect(await readFile(storage.roleFilePath(botId), 'utf8')).toBe('# External')
    expect(storageLogs.length).toBeGreaterThan(0)
  })

  it('syncUpsertPersona clears relocatedTo and relocation pause on replica transition while preserving manual pauses (#6401)', async () => {
    const bot = await manager.create({
      name: 'Relocated Bot',
      handle: 'reloc-bot',
      agentId: 'claude-code',
      description: 'Single host',
      roleMarkdown: '# Role',
    })
    const basePersona: HostSyncBotPersonaItem = {
      kind: 'bot_persona',
      id: bot.id,
      name: 'Relocated Bot',
      handle: 'reloc-bot',
      description: 'Single host',
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
      agentId: 'claude-code',
      model: null,
      effort: null,
      roleMarkdown: '# Role',
      limits: { ...DEFAULT_BOT_LIMITS },
    }

    // Relocate the Bot to another host -> paused + relocatedTo + excluded from sync export.
    await manager.syncUpsertPersona({
      ...basePersona,
      syncMode: 'single_host',
      relocatedTo: { hostId: 'host-b', hostName: 'Mac B', at: 5000 },
    })
    const relocated = await manager.get(bot.id)
    expect(relocated.paused).toBe(true)
    expect(relocated.relocatedTo).toEqual({ hostId: 'host-b', hostName: 'Mac B', at: 5000 })
    expect(await manager.hasSyncableBot(bot.id)).toBe(false)
    expect(await manager.exportPersonasForSync()).toEqual([])

    // Transitioning to replica clears relocatedTo, unpauses, and restores sync exportability.
    await manager.syncUpsertPersona({
      ...basePersona,
      syncMode: 'replica',
      description: 'Replica active',
    })
    const reactivated = await manager.get(bot.id)
    expect(reactivated.syncMode).toBe('replica')
    expect(reactivated.relocatedTo).toBeUndefined()
    expect(reactivated.paused).toBe(false)
    expect(await manager.hasSyncableBot(bot.id)).toBe(true)
    expect((await manager.exportPersonasForSync()).map((p) => p.bot.id)).toEqual([bot.id])

    // Manual pause on an already-active replica Bot must be preserved across subsequent persona syncs.
    await manager.setPaused(bot.id, true)
    await manager.syncUpsertPersona({
      ...basePersona,
      syncMode: 'replica',
      description: 'Replica edited while manually paused',
    })
    const stillPaused = await manager.get(bot.id)
    expect(stillPaused.paused).toBe(true)
    expect(stillPaused.description).toBe('Replica edited while manually paused')

    // BotStorage self-heals legacy bot.json files containing both syncMode='replica' and relocatedTo.
    const rawConfig = JSON.parse(await readFile(botJsonOf(bot.id), 'utf8')) as Record<
      string,
      unknown
    >
    rawConfig.syncMode = 'replica'
    rawConfig.paused = true
    rawConfig.relocatedTo = { hostId: 'host-b', hostName: 'Mac B', at: 5000 }
    await writeFile(botJsonOf(bot.id), `${JSON.stringify(rawConfig, null, 2)}\n`, 'utf8')
    const storage = new BotStorage(dir, () => {})
    const healed = (await storage.loadAllBots()).find((entry) => entry.bot.id === bot.id)?.bot
    expect(healed?.syncMode).toBe('replica')
    expect(healed?.relocatedTo).toBeUndefined()
    expect(healed?.paused).toBe(false)
  })

  it('syncDeletePersona protects active single-host Bots while allowing replica and relocated stub deletions (#6391)', async () => {
    const singleBot = await manager.create({
      name: 'Active Single',
      handle: 'active-single',
      agentId: 'claude-code',
      roleMarkdown: '# Single',
    })
    const replicaBot = await manager.create({
      name: 'Replica Copy',
      handle: 'replica-copy',
      agentId: 'claude-code',
      syncMode: 'replica',
      roleMarkdown: '# Replica',
    })

    warnings = []
    expect(await manager.syncDeletePersona(singleBot.id)).toBe(false)
    expect((await manager.list()).bots.some((b) => b.id === singleBot.id)).toBe(true)
    expect(warnings.some((w) => w.includes('Refused remote sync deletion'))).toBe(true)

    expect(await manager.syncDeletePersona(replicaBot.id)).toBe(true)
    expect((await manager.list()).bots.some((b) => b.id === replicaBot.id)).toBe(false)

    // Once marked relocated to another host, syncDeletePersona may remove the archived stub.
    await manager.syncUpsertPersona({
      kind: 'bot_persona',
      id: singleBot.id,
      name: singleBot.name,
      handle: singleBot.handle,
      description: singleBot.description,
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
      agentId: 'claude-code',
      model: null,
      effort: null,
      roleMarkdown: '# Single',
      limits: { ...DEFAULT_BOT_LIMITS },
      syncMode: 'single_host',
      relocatedTo: { hostId: 'host-other', hostName: 'Other Mac', at: 9000 },
    })
    expect(await manager.syncDeletePersona(singleBot.id)).toBe(true)
    expect((await manager.list()).bots.some((b) => b.id === singleBot.id)).toBe(false)
  })

  it('syncUpsertPersona restores pack avatar files from an installed pack and falls back to preset when missing', async () => {
    const incomingPackAvatar = {
      kind: 'pack' as const,
      packId: 'linecraft',
      avatarId: 'bot-head',
      mode: 'tinted' as const,
      palette: 'indigo' as const,
      file: 'avatar-idle.deadbeefcafe.svg',
      stateFiles: {
        idle: 'avatar-idle.deadbeefcafe.svg',
        working: 'avatar-working.deadbeefcafe.svg',
      },
    }

    // When the pack is NOT installed here, creating a synced Bot must not store broken pack file pointers.
    const createdWithoutPack = await manager.syncUpsertPersona({
      kind: 'bot_persona',
      id: 'bot-packmissing1',
      name: 'No Pack',
      handle: 'no-pack',
      description: 'Synced without pack',
      avatar: incomingPackAvatar,
      agentId: 'claude-code',
      model: null,
      effort: null,
      roleMarkdown: '# Role',
      limits: { ...DEFAULT_BOT_LIMITS },
    })
    expect(createdWithoutPack.status).toBe('created')
    const missingBot = await manager.get('bot-packmissing1')
    expect(missingBot.avatar).toEqual({ kind: 'preset', preset: 'fox', palette: 'indigo' })

    // Install the pack locally, then sync a Bot using that pack -> files are copied into its folder.
    const enc = (s: string) => new TextEncoder().encode(s)
    const svgIdle =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="36" fill="currentColor"/></svg>'
    const svgWork =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="20" y="20" width="60" height="60" fill="currentColor"/></svg>'
    const installed = await manager.avatarPacks.installFromFiles(
      [
        {
          path: 'avatars.json',
          bytes: enc(
            JSON.stringify({
              format: 1,
              id: 'linecraft',
              version: '1.0.0',
              name: 'Linecraft',
              description: 'Test pack',
              avatars: [
                {
                  id: 'bot-head',
                  name: 'Bot Head',
                  mode: 'tinted',
                  defaultPalette: 'indigo',
                  states: {
                    idle: 'assets/idle.svg',
                    working: 'assets/work.svg',
                  },
                },
              ],
            }),
          ),
        },
        { path: 'assets/idle.svg', bytes: enc(svgIdle) },
        { path: 'assets/work.svg', bytes: enc(svgWork) },
      ],
      { kind: 'local', path: '/tmp/linecraft' },
    )
    expect(installed.ok).toBe(true)

    const createdWithPack = await manager.syncUpsertPersona({
      kind: 'bot_persona',
      id: 'bot-packpresent1',
      name: 'With Pack',
      handle: 'with-pack',
      description: 'Synced with pack',
      avatar: incomingPackAvatar,
      agentId: 'claude-code',
      model: null,
      effort: null,
      roleMarkdown: '# Role',
      limits: { ...DEFAULT_BOT_LIMITS },
    })
    expect(createdWithPack.status).toBe('created')
    const presentBot = await manager.get('bot-packpresent1')
    expect(presentBot.avatar.kind).toBe('pack')
    if (presentBot.avatar.kind === 'pack') {
      expect(await manager.avatars.read(presentBot.id, presentBot.avatar.file)).not.toBeNull()
      expect(
        await manager.avatars.read(presentBot.id, presentBot.avatar.stateFiles?.working),
      ).not.toBeNull()
    }
  })
})
