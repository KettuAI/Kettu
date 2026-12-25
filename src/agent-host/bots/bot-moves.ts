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
import { hostReachable, unreachableText } from '@shared/host-reach'
import { HostError, invalidParams, notFound } from '../errors'
import type { AwayBotWork } from '../sessions/moved-bot-chats'
import { t } from '../i18n'
import type { BotChannelManager } from './channels/manager'
import { botExportName, botExportZip } from './export'
import { assertMayLeave } from './external'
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
import { mebibytes } from './chat-text'
import { blankMainChat, withReturnedChats } from './moved-chats'
import type { BotGroups } from './bot-groups'
import type { RequestLedger } from './request-ledger'
import type { BotTargets } from './bot-targets'

/** What it needs of the Bot manager. */
export interface BotMovesHost {
  readonly deps: BotManagerDeps
  readonly storage: BotStorage
  readonly channels: BotChannelManager
  readonly bots: Map<string, Bot>
  readonly roles: Map<string, BotRoleSnapshot>
  readonly requests: RequestLedger
  readonly targets: BotTargets
  readonly groups: BotGroups
  now(): number
  load(): Promise<void>
  writeBot(botId: string, write: () => Promise<void>): Promise<void>
  refreshRole(botId: string, options?: { forceRead?: boolean }): Promise<BotRoleSnapshot>
  openChatSessions(bot: Bot): string[]
  emitBotChanged(bot: Bot, options?: { refreshRole?: boolean }): Promise<BotView>
  persistRequests(): Promise<void>
  persistBot(botId: string): Promise<void>
  /** Marks the chat of an archived session archived. */
  syncChatArchived(sessionId: string): Promise<unknown>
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
   * once no work of its own still runs. Its chats stay here, archived and read-only, and work
   * sessions stay owned by the Bot with their home host updated.
   */
  async moveHome(botId: string, hostId: string): Promise<void> {
    await this.host.load()
    const bot = this.host.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    // The other computer has it already, and only clearing this copy away failed.
    if (bot.relocatedTo?.leaving) return this.finishLeaving(bot)
    assertMayLeave(bot)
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
    if (!hostReachable(target)) {
      throw new HostError('conflict', unreachableText(target, `${target.name} is offline.`))
    }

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
    const groupName = await this.host.groups.nameFor(botId).catch(() => null)
    const bundle: BotMoveBundle = {
      toHostId: hostId,
      // Chat sessions stay behind on this computer, so only the main chat goes along.
      bot: movedBot({
        ...latestBot,
        mainSessionId: null,
        unread: false,
        chats: blankMainChat(latestBot),
      }),
      roleMarkdown: roleSnapshot.markdown,
      avatar,
      memory: memoryDir ? await collectMoveFiles(memoryDir, budget) : [],
      workspace: await collectMoveFiles(this.host.storage.workspaceDir(bot.id), budget),
      requests: [...requests.values()],
      ...(groupName !== null ? { groupName } : {}),
    }
    const res = await this.host.callRemote({ kind: 'move_bot', hostId, bundle })
    if (!res.ok) throw new HostError('conflict', res.message)
    // Written down first, so a stop from here on leaves no second Bot at work on this computer.
    const left: Bot = {
      ...(this.host.bots.get(botId) ?? latestBot),
      paused: true,
      relocatedTo: { hostId, hostName: target.name, at: this.host.now(), leaving: true },
    }
    this.host.bots.set(botId, left)
    await this.host.persistBot(botId)
    await this.finishLeaving(left)
  }

  /** Clears away what is left here of a Bot another computer has taken in, apart from its chats. */
  private async finishLeaving(bot: Bot): Promise<void> {
    const hostId = bot.relocatedTo?.hostId
    if (!hostId) return
    const memoryDir = this.host.deps.memoryDir?.(bot.id) ?? null
    await this.host.removeBotRecord(bot.id, { kind: 'moved', hostId })
    if (memoryDir) await rm(memoryDir, { recursive: true, force: true })
    this.host.deps.log('info', `Bot ${bot.id} moved to ${bot.relocatedTo?.hostName ?? hostId}`)
  }

  /** Finishes the moves a stop of Kettu cut off after the other computer had the Bot. */
  async finishCutMoves(): Promise<void> {
    for (const bot of [...this.host.bots.values()]) {
      if (!bot.relocatedTo?.leaving) continue
      await this.finishLeaving(bot).catch((error: unknown) => {
        this.host.deps.log('warn', `Could not finish the move of Bot ${bot.id}: ${String(error)}`)
      })
    }
  }

  /**
   * Gives Bots that live here what is kept from before they moved away: one Bot that just came
   * in, or all of them at start, after a stop in between.
   */
  async bringBack(botId?: string): Promise<void> {
    await this.bringChatsBack(botId)
    await this.bringWorkBack(botId)
  }

  /**
   * Makes the work sessions here the Bot's own again. Its work record came along, so it tells
   * them from those that a copy of the Bot on another computer, with the same id, sent here.
   * Which computer they name does not: the Bot may come back from another one than it left for.
   */
  private async bringWorkBack(botId?: string): Promise<void> {
    const moved = this.host.deps.sessions.movedChats?.()
    const away = new Map<string, AwayBotWork[]>()
    for (const item of moved?.workAway() ?? []) {
      const bot = this.host.bots.get(item.botId)
      if (!bot || bot.relocatedTo || (botId !== undefined && item.botId !== botId)) continue
      away.set(item.botId, [...(away.get(item.botId) ?? []), item])
    }
    for (const [id, items] of away) {
      try {
        await this.host.requests.recall(items.map((item) => item.requestId))
        const own = items.filter((item) => this.host.requests.get(item.requestId)?.botId === id)
        if (own.length === 0) continue
        let corrected = false
        for (const { requestId, sessionId } of own) {
          const request = this.host.requests.get(requestId)!
          // Another computer may have known this one by an id that says nothing here.
          if (request.sessionId !== sessionId || request.targetHostId === null) continue
          request.targetHostId = null
          corrected = true
        }
        if (corrected) await this.host.persistRequests()
        moved!.takeWorkBack(own.map((item) => item.sessionId))
        const { name, handle } = this.host.bots.get(id)!
        this.host.deps.sessions.syncBotIdentity?.(id, { botName: name, botHandle: handle })
      } catch (error) {
        this.host.deps.log('warn', `Could not bring back the work of Bot ${id}: ${String(error)}`)
      }
    }
  }

  /** The Bot lists its chats before their sessions open, so the next start makes up for a stop. */
  private async bringChatsBack(botId?: string): Promise<void> {
    const moved = this.host.deps.sessions.movedChats?.()
    const kept = moved?.list() ?? []
    for (const id of new Set(kept.map((item) => item.botId))) {
      const bot = this.host.bots.get(id)
      if (!bot || bot.relocatedTo || (botId !== undefined && id !== botId)) continue
      try {
        const chats = kept.filter((item) => item.botId === id)
        this.host.bots.set(id, withReturnedChats(bot, chats))
        await this.host.persistBot(id)
        for (const sessionId of await moved!.giveBack(id)) {
          await this.host.syncChatArchived(sessionId)
        }
      } catch (error) {
        this.host.deps.log('warn', `Could not bring back the chats of Bot ${id}: ${String(error)}`)
      }
    }
  }

  /**
   * Takes in a Bot another computer moved here. `fromHostId` is that computer's id here: what was
   * its own becomes that computer, and what named this one becomes this computer's own.
   */
  async moveIn(bundle: BotMoveBundle, fromHostId: string): Promise<BotView> {
    await this.host.load()
    const parsed = parseMovedBot(bundle.bot)
    if (!parsed || parsed.external) throw invalidParams('The moved Bot is not a valid Bot.')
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
      chats: blankMainChat(parsed),
      unread: false,
      homeClaimedAt: this.host.now(),
      updatedAt: this.host.now(),
    }
    delete bot.relocatedTo
    delete bot.defaultChatId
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
    await this.bringBack(bot.id)
    if (bundle.groupName !== undefined) {
      await this.host.groups.join(bot.id, bundle.groupName).catch((error: unknown) => {
        this.host.deps.log('warn', `Could not group Bot ${bot.id}: ${String(error)}`)
      })
    }
    await this.host.channels.syncAll()
    this.host.deps.log('info', `Bot ${bot.id} moved in from ${fromHostId}`)
    return this.host.emitBotChanged(this.host.bots.get(bot.id) ?? bot)
  }
}
