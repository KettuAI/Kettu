import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  BOT_EXPORT_MAX_BYTES,
  BOT_MOVE_MAX_BYTES,
  BOT_ROLE_CHARS,
  BOT_TERMINAL_STATUSES,
  settleBotGrantHolds,
  type Bot,
  type BotChangeFailReason,
  type BotMoveBundle,
  type BotMoveFile,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import type { BotChannelManager } from './channels/manager'
import { botExportName, botExportZip } from './export'
import {
  type BotStorage,
  collectMoveFiles,
  isSafeMovePath,
  movedBot,
  parseMovedBot,
  parseMovedRequest,
  writeMoveFiles,
  type BotRoleSnapshot,
} from './storage'
import type { BotManagerDeps } from './manager-deps'
import { mebibytes, mainChatOnly } from './chat-text'
import type { BotTargets } from './bot-targets'

/** What it needs of the Bot manager. */
export interface BotMovesHost {
  readonly deps: BotManagerDeps
  readonly storage: BotStorage
  readonly channels: BotChannelManager
  readonly bots: Map<string, Bot>
  readonly roles: Map<string, BotRoleSnapshot>
  readonly requests: Map<string, BotRequest>
  readonly targets: BotTargets
  now(): number
  load(): Promise<void>
  writeBot(botId: string, write: () => Promise<void>): Promise<void>
  refreshRole(botId: string, options?: { forceRead?: boolean }): Promise<BotRoleSnapshot>
  openChatSessions(bot: Bot): string[]
  emitBotChanged(bot: Bot, options?: { refreshRole?: boolean }): Promise<BotView>
  persistRequests(): Promise<void>
  removeBotRecord(
    botId: string,
    mode: { kind: 'delete'; keepSessions: boolean } | { kind: 'moved'; hostId: string },
  ): Promise<void>
  callRemote(call: BotRemoteCall): Promise<BotRemoteAnswer>
}

/** Exporting a Bot and moving it to another computer. */
export class BotMoves {
  constructor(private readonly host: BotMovesHost) {}

  /**
   * A zip of the Bot's definition, ROLE.md, chats, memory and space, for the user to keep before
   * deleting it. Refused once its files or the zip pass `limit`.
   */
  async export(
    botId: string,
    limit = BOT_EXPORT_MAX_BYTES,
  ): Promise<{ fileName: string; bytes: Uint8Array }> {
    await this.host.load()
    const bot = this.host.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    let avatar: BotMoveFile | null = null
    if (
      (bot.avatar.kind === 'image' || bot.avatar.kind === 'pack') &&
      isSafeMovePath(bot.avatar.file)
    ) {
      const bytes = await readFile(
        path.join(this.host.storage.botDir(bot.id), bot.avatar.file),
      ).catch(() => null)
      if (bytes) avatar = { path: bot.avatar.file, data: bytes.toString('base64') }
    }
    const budget = { left: limit }
    const memoryDir = this.host.deps.memoryDir?.(bot.id) ?? null
    let memory: BotMoveFile[]
    let space: BotMoveFile[]
    try {
      memory = memoryDir ? await collectMoveFiles(memoryDir, budget, limit) : []
      space = await collectMoveFiles(this.host.storage.workspaceDir(bot.id), budget, limit)
    } catch {
      throw new HostError(
        'conflict',
        t(limit < BOT_EXPORT_MAX_BYTES ? 'bot.export.tooLargeHere' : 'bot.export.tooLarge', {
          mb: mebibytes(limit),
        }),
      )
    }
    const chats = (await this.host.deps.sessions.botChatTurns?.(bot.id)) ?? []
    const names = new Map(this.host.deps.agents().map((agent) => [agent.id, agent.name]))
    const roleSnapshot = await this.host.refreshRole(bot.id)
    const bytes = await botExportZip({
      bot: this.host.bots.get(bot.id) ?? bot,
      roleMarkdown: roleSnapshot.markdown,
      avatar,
      chats,
      memory,
      space,
      agentName: (agentId) => names.get(agentId) ?? agentId,
    })
    if (bytes.byteLength > limit) {
      throw new HostError(
        'conflict',
        t(limit < BOT_EXPORT_MAX_BYTES ? 'bot.export.tooLargeHere' : 'bot.export.tooLarge', {
          mb: mebibytes(limit),
        }),
      )
    }
    return { fileName: botExportName(bot, this.host.now()), bytes }
  }

  /**
   * Moves a Bot to another home computer with its role, memory, folder, grants and work record,
   * once no work of its own still runs; old main sessions are removed and work sessions stay owned
   * by the Bot with their home host updated.
   */
  async moveHome(botId: string, hostId: string): Promise<void> {
    await this.host.load()
    const bot = this.host.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const unfinished = [...this.host.requests.values()].some(
      (r) => r.botId === botId && !BOT_TERMINAL_STATUSES.has(r.status),
    )
    const mainRunning = this.host
      .openChatSessions(bot)
      .some((sessionId) => this.host.deps.sessions.isSessionRunning(sessionId))
    if (unfinished || mainRunning) {
      throw new HostError(
        'conflict',
        `Bot "${bot.name}" still has work running or waiting. Move it once that work has finished or been cancelled.`,
      )
    }
    const targets = await this.host.targets.discoverAllTargets()
    const target = targets.find((t) => t.hostId === hostId)
    if (!target) throw notFound(`Computer ${hostId} not found`)
    if (!target.online) throw new HostError('conflict', `${target.name} is offline.`)

    const budget = { left: BOT_MOVE_MAX_BYTES }
    let avatar: BotMoveBundle['avatar'] = null
    if (
      (bot.avatar.kind === 'image' || bot.avatar.kind === 'pack') &&
      isSafeMovePath(bot.avatar.file)
    ) {
      const bytes = await readFile(
        path.join(this.host.storage.botDir(bot.id), bot.avatar.file),
      ).catch(() => null)
      if (bytes) avatar = { fileName: bot.avatar.file, data: bytes.toString('base64') }
    }
    const memoryDir = this.host.deps.memoryDir?.(bot.id) ?? null
    const roleSnapshot = await this.host.refreshRole(bot.id)
    const latestBot = this.host.bots.get(bot.id) ?? bot
    const older = await this.host.storage.records.allRequests(botId)
    if (!older) throw new HostError('unavailable', 'The work record could not be read. Try again.')
    const requests = new Map(older.map((request) => [request.id, request]))
    for (const r of this.host.requests.values()) if (r.botId === botId) requests.set(r.id, r)
    const bundle: BotMoveBundle = {
      toHostId: hostId,
      // Chat sessions stay behind on this computer, so only the main chat goes along.
      bot: movedBot({
        ...latestBot,
        mainSessionId: null,
        unread: false,
        chats: mainChatOnly(latestBot),
      }),
      roleMarkdown: roleSnapshot.markdown,
      avatar,
      memory: memoryDir ? await collectMoveFiles(memoryDir, budget) : [],
      workspace: await collectMoveFiles(this.host.storage.workspaceDir(bot.id), budget),
      requests: [...requests.values()],
    }
    const res = await this.host.callRemote({ kind: 'move_bot', hostId, bundle })
    if (!res.ok) throw new HostError('conflict', res.message)
    await this.host.removeBotRecord(botId, { kind: 'moved', hostId })
    if (memoryDir) await rm(memoryDir, { recursive: true, force: true })
    this.host.deps.log('info', `Bot ${botId} moved to ${target.name}`)
  }

  /**
   * Takes in a Bot another computer moved here. `fromHostId` is that computer's id here: what was
   * its own becomes that computer, and what named this one becomes this computer's own.
   */
  async moveIn(bundle: BotMoveBundle, fromHostId: string): Promise<BotView> {
    await this.host.load()
    const parsed = parseMovedBot(bundle.bot)
    if (!parsed) throw invalidParams('The moved Bot is not a valid Bot.')
    if (this.host.bots.has(parsed.id)) {
      throw new HostError('conflict', `Bot "${parsed.name}" already lives on this computer.`)
    }
    if ([...this.host.bots.values()].some((b) => b.handle === parsed.handle)) {
      throw new HostError('conflict', `Another Bot here already uses @${parsed.handle}.`, {
        reason: 'handle_taken' satisfies BotChangeFailReason,
        handle: parsed.handle,
      })
    }
    const hostOf = (hostId: string | null): string | null =>
      hostId === bundle.toHostId ? null : hostId === null ? fromHostId : hostId
    const grants = parsed.grants.map((grant) =>
      grant.kind === 'ssh' || grant.kind === 'mcp_tool'
        ? grant
        : { ...grant, hostId: hostOf(grant.hostId) },
    )
    let bot: Bot = {
      ...parsed,
      grants,
      mainSessionId: null,
      chats: mainChatOnly(parsed),
      unread: false,
      homeClaimedAt: this.host.now(),
      updatedAt: this.host.now(),
    }
    delete bot.relocatedTo
    // Their secrets stay in the old computer's key store, so entries are made again here.
    delete bot.webhooks
    bot = settleBotGrantHolds(bot)
    const requests = bundle.requests
      .map((raw) => parseMovedRequest(raw))
      .filter((r): r is BotRequest => r !== null && r.botId === bot.id)
      .map((r) => ({ ...r, targetHostId: hostOf(r.targetHostId) }))

    const movedRoleMarkdown = bundle.roleMarkdown.slice(0, BOT_ROLE_CHARS)
    const movedRole: { snapshot: BotRoleSnapshot | null } = { snapshot: null }
    await this.host.writeBot(bot.id, async () => {
      await this.host.storage.saveBotConfig(bot)
      movedRole.snapshot = await this.host.storage.saveRole(bot.id, movedRoleMarkdown)
    })
    await writeMoveFiles(this.host.storage.workspaceDir(bot.id), bundle.workspace)
    const memoryDir = this.host.deps.memoryDir?.(bot.id)
    if (memoryDir && bundle.memory.length > 0) await writeMoveFiles(memoryDir, bundle.memory)
    if (bundle.avatar && isSafeMovePath(bundle.avatar.fileName)) {
      await writeFile(
        path.join(this.host.storage.botDir(bot.id), bundle.avatar.fileName),
        Buffer.from(bundle.avatar.data, 'base64'),
      )
    }
    this.host.bots.set(bot.id, bot)
    if (movedRole.snapshot) this.host.roles.set(bot.id, movedRole.snapshot)
    for (const request of requests) this.host.requests.set(request.id, request)
    await this.host.persistRequests()
    await this.host.channels.syncAll()
    this.host.deps.log('info', `Bot ${bot.id} moved in from ${fromHostId}`)
    return this.host.emitBotChanged(bot)
  }
}
