import { lstat, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  BOT_EXPORT_MAX_BYTES,
  BOT_MOVE_MAX_BYTES,
  BOT_MOVE_VERIFIED_SINCE,
  BOT_ROLE_CHARS,
  BOT_TERMINAL_STATUSES,
  botChats,
  hostSupportsVerifiedBotMove,
  settleBotGrantHolds,
  type Bot,
  type BotAvatar,
  type BotChangeFailReason,
  type BotMoveAvatarFile,
  type BotMoveBundle,
  type BotMoveFile,
  type BotMoveInResult,
  type BotMoveVerification,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import { hostReachable, unreachableText } from '@shared/host-reach'
import type { Platform } from '@shared/platform'
import { HostError, invalidParams, notFound } from '../errors'
import type { AwayBotWork } from '../sessions/moved-bot-chats'
import { t } from '../i18n'
import { avatarFiles } from './avatar-files'
import type { BotChannelManager } from './channels/manager'
import { botExportName, botExportZip } from './export'
import { assertMayLeave } from './external'
import {
  canonicalMovePath,
  MoveFileLimitError,
  readMoveFile,
  restoreSetAsideDir,
  setAsideExistingDir,
  validateMoveFiles,
} from './move-files'
import {
  type BotStorage,
  UnsupportedMoveEntryError,
  collectMoveFiles,
  expectedMoveChecks,
  extractMoveVerification,
  inspectMoveFiles,
  isSafeMovePath,
  movedBot,
  parseMovedBot,
  parseMovedRequest,
  verifyMoveAvatars,
  verifyMoveEntries,
  writeMoveFiles,
  type BotRoleSnapshot,
} from './storage'
import type { BotManagerDeps } from './manager-deps'
import { mebibytes } from './chat-text'
import { blankMainChat, withReturnedChats } from './moved-chats'
import type { BotGroups } from './bot-groups'
import type { RequestLedger } from './request-ledger'
import type { BotTargets } from './bot-targets'

async function readAvatarFile(file: string, name: string, remaining: number, limit: number) {
  const result = await readMoveFile(file, name, remaining, limit).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  return result?.bytes ?? null
}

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
    mode:
      | { kind: 'delete'; keepSessions: boolean }
      | { kind: 'moved'; hostId: string; keepFiles?: boolean },
  ): Promise<void>
  callRemote(call: BotRemoteCall): Promise<BotRemoteAnswer>
}

/** Exporting a Bot and moving it to another computer. */
export class BotMoves {
  p = new Set<{ id: string; handle: string; m?: number; s?: BotRequest[]; q?: Promise<void> }>()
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
    const budget = { left: limit }
    const avatars: BotMoveFile[] = []
    for (const fileName of new Set(avatarFiles(bot.avatar))) {
      if (!isSafeMovePath(fileName)) continue
      const file = path.join(this.host.storage.botDir(bot.id), fileName)
      const bytes = await readAvatarFile(file, fileName, budget.left, limit).catch((error) => {
        if (!(error instanceof MoveFileLimitError)) throw error
        throw new HostError(
          'conflict',
          t(limit < BOT_EXPORT_MAX_BYTES ? 'bot.export.tooLargeHere' : 'bot.export.tooLarge', {
            mb: mebibytes(limit),
          }),
        )
      })
      if (!bytes) continue
      budget.left -= bytes.byteLength
      avatars.push({ path: fileName, data: bytes.toString('base64') })
    }
    const primaryAvatarFile =
      bot.avatar.kind === 'image' || bot.avatar.kind === 'pack' ? bot.avatar.file : null
    const avatar = primaryAvatarFile
      ? (avatars.find((entry) => entry.path === primaryAvatarFile) ?? null)
      : null
    const memoryDir = this.host.deps.memoryDir?.(bot.id) ?? null
    let memory: BotMoveFile[]
    let space: BotMoveFile[]
    try {
      memory = memoryDir ? await collectMoveFiles(memoryDir, budget, limit) : []
      space = await collectMoveFiles(this.host.storage.workspaceDir(bot.id), budget, limit)
    } catch (error) {
      if (error instanceof UnsupportedMoveEntryError) {
        throw new HostError('conflict', t('bot.move.unsupportedEntry', { path: error.relPath }))
      }
      if (!(error instanceof MoveFileLimitError)) throw error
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
      avatars,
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
    if (!hostSupportsVerifiedBotMove(target.version)) {
      throw new HostError(
        'conflict',
        t('bot.move.targetNeedsUpdate', {
          name: target.name,
          version: BOT_MOVE_VERIFIED_SINCE,
        }),
      )
    }

    const budget = { left: BOT_MOVE_MAX_BYTES }
    const roleSnapshot = await this.host.refreshRole(bot.id)
    const latestBot = this.host.bots.get(bot.id) ?? bot
    const collectedAvatars: BotMoveAvatarFile[] = []
    for (const fileName of new Set(avatarFiles(latestBot.avatar))) {
      if (!isSafeMovePath(fileName)) continue
      const file = path.join(this.host.storage.botDir(bot.id), fileName)
      const bytes = await readAvatarFile(file, fileName, budget.left, BOT_MOVE_MAX_BYTES)
      if (!bytes) continue
      budget.left -= bytes.byteLength
      collectedAvatars.push({ fileName, data: bytes.toString('base64') })
    }
    const primaryAvatarFile =
      latestBot.avatar.kind === 'image' || latestBot.avatar.kind === 'pack'
        ? latestBot.avatar.file
        : null
    const avatar: BotMoveBundle['avatar'] = primaryAvatarFile
      ? (collectedAvatars.find((entry) => entry.fileName === primaryAvatarFile) ?? null)
      : null
    const memoryDir = this.host.deps.memoryDir?.(bot.id) ?? null
    let memory: BotMoveFile[]
    let workspace: BotMoveFile[]
    try {
      memory = memoryDir ? await collectMoveFiles(memoryDir, budget) : []
      workspace = await collectMoveFiles(this.host.storage.workspaceDir(bot.id), budget)
    } catch (error) {
      if (error instanceof UnsupportedMoveEntryError) {
        throw new HostError('conflict', t('bot.move.unsupportedEntry', { path: error.relPath }))
      }
      throw error
    }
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
      ...(collectedAvatars.length > 0 ? { avatarFiles: collectedAvatars } : {}),
      memory,
      workspace,
      requests: [...requests.values()],
      ...(groupName !== null ? { groupName } : {}),
    }
    const res = await this.host.callRemote({ kind: 'move_bot', hostId, bundle })
    if (!res.ok) throw new HostError('conflict', res.message)

    // The target host has already activated the Bot. Always retire this local copy so only one
    // Bot stays active, but keep the original files on disk if verification fails or is absent.
    const expectedWorkspace = expectedMoveChecks(workspace)
    const expectedMemory = expectedMoveChecks(memory)
    const expectedAvatars = collectedAvatars.map((entry) => ({
      fileName: entry.fileName,
      size: Buffer.from(entry.data, 'base64').byteLength,
    }))
    const hasFilesToVerify =
      expectedWorkspace.length > 0 || expectedMemory.length > 0 || expectedAvatars.length > 0
    const verification = extractMoveVerification(res.data)
    let verificationIssue: { kind: 'missing' } | { kind: 'mismatch'; detail: string } | null = null
    if (hasFilesToVerify && !verification) {
      verificationIssue = { kind: 'missing' }
    } else if (verification) {
      const checkExecutable = verification.preservesExecutable
      const mismatch =
        verifyMoveEntries('workspace', expectedWorkspace, verification.workspace, {
          checkExecutable,
          requireExecutable: checkExecutable,
        }) ??
        verifyMoveEntries('memory', expectedMemory, verification.memory, {
          checkExecutable,
          requireExecutable: checkExecutable,
        }) ??
        verifyMoveAvatars(expectedAvatars, verification.avatars)
      if (mismatch) verificationIssue = { kind: 'mismatch', detail: mismatch }
    }

    const keepFiles = verificationIssue !== null
    // Written down first, so a stop from here on leaves no second Bot at work on this computer.
    const left: Bot = {
      ...(this.host.bots.get(botId) ?? latestBot),
      paused: true,
      relocatedTo: {
        hostId,
        hostName: target.name,
        at: this.host.now(),
        leaving: true,
        ...(keepFiles ? { keepFiles: true as const } : {}),
      },
    }
    this.host.bots.set(botId, left)
    await this.host.persistBot(botId)
    await this.finishLeaving(left)

    if (verificationIssue !== null) {
      const botDir = this.host.storage.botDir(bot.id)
      const keptPath = memoryDir && expectedMemory.length > 0 ? `${botDir}, ${memoryDir}` : botDir
      throw new HostError(
        'conflict',
        verificationIssue.kind === 'missing'
          ? t('bot.move.unverifiedKept', {
              name: latestBot.name,
              host: target.name,
              path: keptPath,
            })
          : t('bot.move.verifyFailedKept', {
              name: latestBot.name,
              host: target.name,
              detail: verificationIssue.detail,
              path: keptPath,
            }),
      )
    }
  }

  /** Clears away what is left here of a Bot another computer has taken in, apart from its chats. */
  private async finishLeaving(bot: Bot): Promise<void> {
    const hostId = bot.relocatedTo?.hostId
    if (!hostId) return
    const keepFiles = bot.relocatedTo?.keepFiles === true
    const memoryDir = this.host.deps.memoryDir?.(bot.id) ?? null
    await this.host.removeBotRecord(bot.id, { kind: 'moved', hostId, keepFiles })
    if (memoryDir && !keepFiles) await rm(memoryDir, { recursive: true, force: true })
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

  at = (i = '', m = 1) => [...this.p].find((x) => (x.m ?? 0) >= m && x.id === i)
  go(id = '', h = '', l = 9, q = Promise.resolve(), g = Promise.withResolvers(), s?: BotRequest[]) {
    if (l > 1 && this.at(id)) throw new HostError('conflict', `Bot ${id} is busy`)
    const p = { id, handle: h, m: 0, q, g, s, [Symbol.dispose]: () => g.resolve(this.p.delete(p)) }
    return ((l > 1 || (!l && !this.at(id) && !this.hasHandle(h, id))) && ++p.m && this.p.add(p), p)
  }
  w = (i = '', f = this.host.load, d?: Promise<void>, p = this.at(i), m = p?.m || !this.end(i)) =>
    m === 1 ? f() : +m > 3 ? (+m > 4 && (p!.m = 2), (p!.q = p!.q!.then(f, f))) : d?.catch(() => {})
  hasHandle = (h: string, id = '', c?: 1, s = [...this.host.bots.values(), ...this.p]) =>
    s.some((b) => b.id !== id && b.handle === h) || !(!c || this.p.add({ id, handle: h }))
  end = (i = '', c = true) => c && this.p.forEach((x) => x.m || x.id !== i || this.p.delete(x))
  skip = (b: Bot, p = 0, s = p) => this.at(b.id) || b.homeClaimedAt! > (s > p && s < 1 / 0 ? s : p)
  r = (d?: string[], q = this.host.requests, m = new Map(q), k = q['deleted'], s = [...this.p]) =>
    s.map((x) => x.s?.map((y) => m.set(y.id, y))) && (d?.map((x) => m.has(x) || k.add(x)) || 1) && m
  v = (t: object, b: Bot, d = { deps: { sessions: {} }, openChatSessions: () => [] }) =>
    t.constructor.prototype.toView.call(Object.assign(Object.create(t), d, { requests: [] }), b)
  /**
   * Takes in a Bot another computer moved here. `fromHostId` is that computer's id here: what was
   * its own becomes that computer, and what named this one becomes this computer's own.
   */
  async moveIn(bundle: BotMoveBundle, fromHostId: string): Promise<BotMoveInResult> {
    await this.host.load()
    const parsed = parseMovedBot(bundle.bot)
    if (!parsed || parsed.external) throw invalidParams('The moved Bot is not a valid Bot.')
    const [h, m, { id, handle, homeClaimedAt: c }] = [this.host, this.host.bots, parsed]
    using p = this.go(id, handle, +!!(m.get(id)?.relocatedTo ?? { leaving: m.has(id) }).leaving)
    if (p.m) await new Promise((r) => h.writeBot(id, () => (r(++p.m), p.g.promise.then(r))))
    const [o, s, w] = [m.get(id), h.deps.sessions, (e: unknown) => h.deps.log('warn', '' + e)]
    if ((p.m < 2 && this.at(id)) || (o && (!o.relocatedTo || o.relocatedTo.leaving))) {
      throw new HostError('conflict', `Bot "${parsed.name}" already lives on this computer.`)
    }
    if (p.m < 2 || this.hasHandle(handle, id)) {
      throw new HostError('conflict', `Another Bot here already uses @${parsed.handle}.`, {
        reason: 'handle_taken' satisfies BotChangeFailReason,
        handle: parsed.handle,
      })
    }
    const k = (r: BotRequest) => r.botId === id && !BOT_TERMINAL_STATUSES.has(r.status)
    if (o && (h.requests.values().some(k) || h.openChatSessions(o).some(s.isSessionRunning)))
      throw new HostError('conflict', `Bot "${o.name}" still has work running or waiting.`)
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

    const platform = this.host.deps.platform
    const incomingAvatars = collectIncomingAvatars(bundle, platform)
    const writtenAvatarNames = new Set(incomingAvatars.map((entry) => entry.fileName))
    bot = { ...bot, avatar: reconcileMovedAvatar(bot.avatar, writtenAvatarNames) }

    const movedRoleMarkdown = bundle.roleMarkdown.slice(0, BOT_ROLE_CHARS)
    const movedRole: { snapshot: BotRoleSnapshot | null } = { snapshot: null }
    const botDir = this.host.storage.botDir(bot.id)
    const memoryDir = this.host.deps.memoryDir?.(bot.id) ?? null
    const preservesExecutable = platform !== 'win32'
    const renamePath = (from: string, to: string) => this.host.storage.renamePath(from, to)
    const writeOpts = {
      allowSymlinks: true,
      platform,
      createSymlink: (target: string, linkPath: string) =>
        this.host.storage.createSymlink(target, linkPath),
    }

    // Validate all incoming workspace and memory paths before touching disk or setting aside folders.
    validateMoveFiles(bundle.workspace, writeOpts)
    if (memoryDir && bundle.memory.length > 0) {
      validateMoveFiles(bundle.memory, writeOpts)
    }

    // Preserve any non-empty leftover folder/memory from an earlier move (e.g. kept after a
    // verification mismatch) under a timestamped sibling path before writing fresh files.
    const setAsideAt = this.host.now()
    let keptBotDir: string | null = null
    let keptMemoryDir: string | null = null
    try {
      keptBotDir = await setAsideExistingDir(botDir, setAsideAt, renamePath)
      if (memoryDir) {
        keptMemoryDir = await setAsideExistingDir(memoryDir, setAsideAt, renamePath)
      }
    } catch (error) {
      if (keptBotDir) {
        await restoreSetAsideDir(keptBotDir, botDir, renamePath, this.host.deps.log)
      }
      throw error
    }

    const [u] = [await h.storage.records.requestsToShow(requests.map((x) => x.id)), (p.m = 9)]
    let moveVerification: BotMoveVerification
    try {
      await this.host.writeBot(bot.id, async () => {
        await ((bot = withStubChats(bot, o, s, c)), writeMoveFiles(h.storage.workspaceDir(id), []))
        movedRole.snapshot = await this.host.storage.saveRole(bot.id, movedRoleMarkdown)
      })
      await writeMoveFiles(this.host.storage.workspaceDir(bot.id), bundle.workspace, writeOpts)
      if (memoryDir && bundle.memory.length > 0) {
        await writeMoveFiles(memoryDir, bundle.memory, writeOpts)
      }
      for (const entry of incomingAvatars) {
        await writeFile(path.join(botDir, entry.fileName), Buffer.from(entry.data, 'base64'))
      }
      const actualWorkspace = await inspectMoveFiles(
        this.host.storage.workspaceDir(bot.id),
        platform,
      )
      const actualMemory = memoryDir ? await inspectMoveFiles(memoryDir, platform) : []
      const actualAvatars: { fileName: string; size: number }[] = []
      for (const entry of incomingAvatars) {
        const info = await lstat(path.join(botDir, entry.fileName))
        actualAvatars.push({ fileName: entry.fileName, size: info.size })
      }
      const expectedAvatars = incomingAvatars.map((entry) => ({
        fileName: entry.fileName,
        size: Buffer.from(entry.data, 'base64').byteLength,
      }))
      const mismatch =
        verifyMoveEntries('workspace', expectedMoveChecks(bundle.workspace), actualWorkspace, {
          checkExecutable: preservesExecutable,
        }) ??
        verifyMoveEntries('memory', expectedMoveChecks(bundle.memory), actualMemory, {
          checkExecutable: preservesExecutable,
        }) ??
        verifyMoveAvatars(expectedAvatars, actualAvatars)
      if (mismatch) {
        throw new HostError(
          'conflict',
          `Moved files verification failed on destination: ${mismatch}`,
        )
      }
      moveVerification = {
        workspace: actualWorkspace,
        memory: actualMemory,
        avatars: actualAvatars,
        preservesExecutable,
      }
      const g = requests[0] && ((p.s = requests), await h.persistRequests(), h.storage.requests)
      await (g?.['stuck'] && g['inFile'] ? lstat('') : ++p.m && h.storage.saveBotConfig(bot))
    } catch (error) {
      await (o ? rm(botDir, { recursive: true, force: true }) : h.storage.deleteBotDir(id)).catch(w)
      if (p.m > 2 && this.r(p.s?.map((x) => (p.s = u) && x.id))) await h.persistRequests().catch(w)
      if (memoryDir) await rm(memoryDir, { recursive: true, force: true }).catch(() => {})
      if (keptBotDir) {
        await restoreSetAsideDir(keptBotDir, botDir, renamePath, this.host.deps.log)
      }
      if (keptMemoryDir && memoryDir) {
        await restoreSetAsideDir(keptMemoryDir, memoryDir, renamePath, this.host.deps.log)
      }
      if (o) await lstat(keptBotDir ?? botDir).catch(() => h.storage.saveBotConfig(o).catch(w))
      throw error
    }
    if (keptBotDir) {
      this.host.deps.log(
        'info',
        `Kept previous folder for Bot ${bot.id} at ${keptBotDir} before moving in`,
      )
    }
    if (keptMemoryDir) {
      this.host.deps.log(
        'info',
        `Kept previous memory folder for Bot ${bot.id} at ${keptMemoryDir} before moving in`,
      )
    }
    await (o ? h.removeBotRecord(id, {} as never) : s.dropPreparedForBot?.(id))?.catch(w)
    this.host.bots.set(bot.id, bot)
    if (movedRole.snapshot) this.host.roles.set(bot.id, movedRole.snapshot)
    for (const request of requests) this.host.requests.set(request.id, request)
    await ((p.m = 4), o && (await h.groups.assign(id, null).catch(w)), h.persistRequests().catch(w))
    await this.bringBack(bot.id)
    if (bundle.groupName !== undefined) {
      await this.host.groups.join(bot.id, bundle.groupName).catch((error: unknown) => {
        this.host.deps.log('warn', `Could not group Bot ${bot.id}: ${String(error)}`)
      })
    }
    for (const x of h.openChatSessions((delete p.s, m.get(id)!))) s.markBotContextDirty?.(x)
    s.syncBotIdentity?.(id, { botName: bot.name, botHandle: handle })
    void (await h.channels.syncAll().catch(w), --p.m, await p.q?.catch(w), p[Symbol.dispose]())
    this.host.deps.log('info', `Bot ${bot.id} moved in from ${fromHostId}`)
    const view = await this.host.emitBotChanged(this.host.bots.get(bot.id) ?? bot)
    return { ...view, moveVerification }
  }
}
export function withStubChats(b: Bot, x?: Bot, s?: Partial<BotManagerDeps['sessions']>, at = 0) {
  const h = [at, x?.homeClaimedAt, x?.relocatedTo?.at].map((n) => (Number.isFinite(n) ? n! + 1 : 1))
  const k = (x ? botChats(x) : []).flatMap((c, _, __, q = c.channel ? '' : c.sessionId!, t = q) => {
    const m = c.kind > 'd' && q && (t = s?.chatSessionState?.(q, x!.id) ?? 'active') !== 'missing'
    const [d, chat] = [c.id === x!.defaultChatId, { ...c, archived: c.archived || t !== 'active' }]
    return m ? [{ botId: x!.id, sessionId: q, isDefault: d || q === x!.mainSessionId, chat }] : []
  })
  return { ...withReturnedChats(b, k), homeClaimedAt: Math.max(b.homeClaimedAt ?? 0, ...h) }
}

const SAFE_AVATAR_FILE = /^(?!bot(?:\.moved)?\.json$|role\.md$|workspace$)[a-z0-9._-]+$/i

function collectIncomingAvatars(bundle: BotMoveBundle, platform: Platform): BotMoveAvatarFile[] {
  const raw =
    bundle.avatarFiles !== undefined ? bundle.avatarFiles : bundle.avatar ? [bundle.avatar] : []
  const seen = new Map<string, string>()
  const out: BotMoveAvatarFile[] = []
  for (const entry of raw) {
    if (!isSafeMovePath(entry.fileName, platform) || !SAFE_AVATAR_FILE.test(entry.fileName)) {
      throw invalidParams(`Unsafe avatar filename in moved Bot: ${entry.fileName}`)
    }
    const key = canonicalMovePath(entry.fileName, platform)
    const existing = seen.get(key)
    if (existing !== undefined) {
      if (existing !== entry.fileName) {
        throw invalidParams(
          `Conflicting avatar filenames in moved Bot: "${existing}" and "${entry.fileName}"`,
        )
      }
      continue
    }
    seen.set(key, entry.fileName)
    out.push(entry)
  }
  return out
}

/** Ensures a moved Bot's avatar never references image or rig files that were not transferred. */
function reconcileMovedAvatar(avatar: BotAvatar, written: ReadonlySet<string>): BotAvatar {
  if (avatar.kind === 'image') {
    return written.has(avatar.file) ? avatar : { kind: 'preset', preset: 'fox', palette: 'fox' }
  }
  if (avatar.kind !== 'pack') return avatar
  if (!written.has(avatar.file)) {
    return { kind: 'preset', preset: 'fox', palette: avatar.palette ?? 'fox' }
  }
  const stateFiles = avatar.stateFiles
    ? Object.fromEntries(
        Object.entries(avatar.stateFiles).filter(
          ([, file]) => typeof file === 'string' && written.has(file),
        ),
      )
    : undefined
  const rigAssets = avatar.rigAssets?.filter((file) => written.has(file))
  const rigFile =
    avatar.rigFile &&
    written.has(avatar.rigFile) &&
    (avatar.rigAssets?.length ?? 0) === (rigAssets?.length ?? 0)
      ? avatar.rigFile
      : undefined
  return {
    kind: 'pack',
    packId: avatar.packId,
    avatarId: avatar.avatarId,
    mode: avatar.mode,
    ...(avatar.palette !== undefined ? { palette: avatar.palette } : {}),
    file: avatar.file,
    ...(stateFiles && Object.keys(stateFiles).length > 0 ? { stateFiles } : {}),
    ...(rigFile ? { rigFile } : {}),
    ...(rigFile && rigAssets && rigAssets.length > 0 ? { rigAssets } : {}),
  }
}
