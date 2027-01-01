// Cross-host `list_bots` formatting and `handoff_to_bot` target resolution / disambiguation,
// extracted from `src/agent-host/bots/tools.ts` to keep `tools.ts` under its size cap.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { START_MODE_CHARS } from '@shared/agents'
import type { BotView } from '@shared/bots'
import type { RemoteHostBots } from '@shared/bot-remote-handoff'
import { externalBot, externalBotLine, listedBots } from './external-listing'
import type { BotHandoffStarted, BotTargetAccessCardDraft } from './manager-deps'
import type { RemoteHandoffCallParams, RemoteHandoffTarget } from './remote-handoffs'

export interface CrossHostBotToolsLookup {
  list(): Promise<{ bots: BotView[] }>
  canSeeBot?(sessionId: string, botId: string): boolean
  listRemoteBots?(options?: { host?: string }): Promise<RemoteHostBots[]>
  localHostRef?(): { hostId: string; hostName: string }
  canSeeRemoteBot?(sessionId: string, bot: BotView): boolean
}

export type ResolvedHandoffTarget =
  { kind: 'local'; bot: BotView } | { kind: 'remote'; target: RemoteHandoffTarget }

const LOCAL_HOST_ALIASES = new Set(['local', 'self', 'this'])

/** Parses optional `host` argument for `list_bots` and `handoff_to_bot`. */
export function parseOptionalHostArg(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('host must be a non-empty string.')
  }
  return value.trim()
}

function matchesLocalHost(
  hostQuery: string,
  localRef: { hostId: string; hostName: string } | undefined,
): boolean {
  const lower = hostQuery.toLowerCase()
  if (LOCAL_HOST_ALIASES.has(lower)) return true
  if (!localRef) return false
  if (localRef.hostId && localRef.hostId === hostQuery) return true
  return localRef.hostName.trim() !== '' && localRef.hostName.trim().toLowerCase() === lower
}

function matchRemoteHost(
  remoteHosts: readonly RemoteHostBots[],
  hostQuery: string,
): RemoteHostBots | undefined {
  const exactId = remoteHosts.find((host) => host.hostId === hostQuery)
  if (exactId) return exactId
  const lower = hostQuery.toLowerCase()
  return remoteHosts.find((host) => host.hostName.trim().toLowerCase() === lower)
}

function formatBotLine(bot: BotView, remoteHost?: { hostId: string; hostName: string }): string {
  if (bot.external) {
    const base = externalBotLine(bot)
    if (!remoteHost) return base
    return base.replace(
      `id=${bot.id}`,
      `id=${bot.id}, host=${remoteHost.hostId} (${remoteHost.hostName})`,
    )
  }
  const fields = [
    `@${bot.handle}`,
    `id=${bot.id}`,
    ...(remoteHost ? [`host=${remoteHost.hostId} (${remoteHost.hostName})`] : []),
    `agent=${bot.agentId}`,
    ...(bot.model ? [`model=${bot.model}`] : []),
    ...(bot.effort ? [`effort=${bot.effort}`] : []),
    `grants=${bot.grants.length}`,
    `status=${bot.status}`,
    `active=${bot.activeCount}`,
    `needsYou=${bot.needsYouCount}`,
    `pendingHost=${bot.pendingHostCount}`,
  ]
  return `- ${bot.name} (${fields.join(', ')})`
}

function serializeListedBot(
  bot: BotView,
  remoteHost?: { hostId: string; hostName: string },
): object {
  const base = bot.external ? externalBot(bot) : listedBots([bot])[0]!
  return remoteHost ? { ...base, hostId: remoteHost.hostId, hostName: remoteHost.hostName } : base
}

/** Lists visible local and paired online remote Bots, optionally filtered to one `host`. */
export async function listBotsAcrossHosts(
  deps: CrossHostBotToolsLookup,
  sessionId: string,
  rawHost: unknown,
  okResult: (text: string, data?: Record<string, unknown>) => CallToolResult,
): Promise<CallToolResult> {
  const hostQuery = parseOptionalHostArg(rawHost)
  const localRef = deps.localHostRef?.()
  const localVisible = async (): Promise<BotView[]> => {
    const all = (await deps.list()).bots
    return all.filter((b) => !b.relocatedTo && (!deps.canSeeBot || deps.canSeeBot(sessionId, b.id)))
  }
  const filterRemote = (bots: readonly BotView[]): BotView[] => {
    const canSee = deps.canSeeRemoteBot
    return bots.filter((b) => !b.relocatedTo && (!canSee || canSee(sessionId, b)))
  }

  if (hostQuery !== undefined) {
    if (matchesLocalHost(hostQuery, localRef)) {
      const bots = await localVisible()
      if (bots.length === 0) return okResult('No Bots configured yet.', { bots: [] })
      return okResult(bots.map((b) => formatBotLine(b)).join('\n'), { bots: listedBots(bots) })
    }
    const remoteHosts = deps.listRemoteBots ? await deps.listRemoteBots({ host: hostQuery }) : []
    const matched = matchRemoteHost(remoteHosts, hostQuery)
    if (!matched) {
      throw new Error(`Host "${hostQuery}" not found. Call list_targets to see paired hosts.`)
    }
    if (!matched.online) {
      throw new Error(`Host "${matched.hostName}" (${matched.hostId}) is currently offline.`)
    }
    const bots = filterRemote(matched.bots)
    if (bots.length === 0) {
      return okResult(`No visible Bots configured on "${matched.hostName}" (${matched.hostId}).`, {
        bots: [],
      })
    }
    const hostMeta = { hostId: matched.hostId, hostName: matched.hostName }
    return okResult(bots.map((b) => formatBotLine(b, hostMeta)).join('\n'), {
      bots: bots.map((b) => serializeListedBot(b, hostMeta)),
    })
  }

  const [localBots, remoteHosts] = await Promise.all([
    localVisible(),
    deps.listRemoteBots ? deps.listRemoteBots() : Promise.resolve<RemoteHostBots[]>([]),
  ])
  const lines: string[] = localBots.map((b) => formatBotLine(b))
  const serialized: object[] = listedBots(localBots)
  for (const host of remoteHosts) {
    if (!host.online) continue
    const hostMeta = { hostId: host.hostId, hostName: host.hostName }
    for (const bot of filterRemote(host.bots)) {
      lines.push(formatBotLine(bot, hostMeta))
      serialized.push(serializeListedBot(bot, hostMeta))
    }
  }
  if (lines.length === 0) return okResult('No Bots configured yet.', { bots: [] })
  return okResult(lines.join('\n'), { bots: serialized })
}

function matchesBotRef(bot: Pick<BotView, 'id' | 'handle'>, clean: string): boolean {
  return bot.handle.toLowerCase() === clean.toLowerCase() || bot.id === clean
}

/** Finds an active local Bot by handle or id without letting relocated stubs shadow live Bots. */
export async function findLiveBot(
  deps: Pick<CrossHostBotToolsLookup, 'list' | 'canSeeBot'> & {
    findByHandle(handle: string): BotView | null | Promise<BotView | null>
    get(botId: string): Promise<BotView>
  },
  clean: string,
  sessionId?: string,
): Promise<BotView | null> {
  const h = await deps.findByHandle(clean)
  let found: BotView | null = h && !h.relocatedTo ? h : null
  if (!found && h) {
    const all = await deps.list().catch(() => ({ bots: [] as BotView[] }))
    found = all.bots.find((b) => !b.relocatedTo && matchesBotRef(b, clean)) ?? null
  }
  const candidate = found ?? (await deps.get(clean).catch(() => null))
  if (!candidate || candidate.relocatedTo) return null
  if (sessionId !== undefined && deps.canSeeBot && !deps.canSeeBot(sessionId, candidate.id)) {
    return null
  }
  return candidate
}

/**
 * Resolves the target Bot for `handoff_to_bot` across this computer and paired online hosts.
 * Uses optional `host` to disambiguate matching handles, and fails with a clear disambiguation
 * message when `host` is omitted and the same `@handle` matches Bots on multiple hosts.
 */
export async function resolveHandoffTarget(
  deps: CrossHostBotToolsLookup & {
    findByHandle(handle: string): BotView | null | Promise<BotView | null>
    get(botId: string): Promise<BotView>
  },
  sessionId: string,
  ref: unknown,
  rawHost: unknown,
): Promise<ResolvedHandoffTarget> {
  if (typeof ref !== 'string' || !ref.trim()) throw new Error('Missing bot id or @handle.')
  const clean = ref.trim().replace(/^@/, '')
  const hostQuery = parseOptionalHostArg(rawHost)
  const localRef = deps.localHostRef?.()

  const findLocal = (): Promise<BotView | null> => findLiveBot(deps, clean, sessionId)

  const allowRemote = (b: BotView): boolean =>
    !b.relocatedTo &&
    matchesBotRef(b, clean) &&
    (!deps.canSeeRemoteBot || deps.canSeeRemoteBot(sessionId, b))

  if (hostQuery !== undefined) {
    if (matchesLocalHost(hostQuery, localRef)) {
      const local = await findLocal()
      if (!local) throw new Error(`Bot ${clean} not found on this host`)
      return { kind: 'local', bot: local }
    }
    const remoteHosts = deps.listRemoteBots ? await deps.listRemoteBots({ host: hostQuery }) : []
    const matchedHost = matchRemoteHost(remoteHosts, hostQuery)
    if (!matchedHost) {
      throw new Error(
        `Host "${hostQuery}" not found. Call list_bots or list_targets to see paired hosts.`,
      )
    }
    if (!matchedHost.online) {
      throw new Error(
        `Host "${matchedHost.hostName}" (${matchedHost.hostId}) is currently offline.`,
      )
    }
    const found = matchedHost.bots.find(allowRemote)
    if (!found) {
      throw new Error(`Bot ${clean} not found on "${matchedHost.hostName}" (${matchedHost.hostId})`)
    }
    return {
      kind: 'remote',
      target: {
        hostId: matchedHost.hostId,
        hostName: matchedHost.hostName,
        platform: matchedHost.platform,
        bot: found,
      },
    }
  }

  const [local, remoteHosts] = await Promise.all([
    findLocal(),
    deps.listRemoteBots ? deps.listRemoteBots() : Promise.resolve<RemoteHostBots[]>([]),
  ])
  const matches: ResolvedHandoffTarget[] = []
  if (local) matches.push({ kind: 'local', bot: local })
  for (const host of remoteHosts) {
    if (!host.online) continue
    for (const bot of host.bots) {
      if (!allowRemote(bot)) continue
      matches.push({
        kind: 'remote',
        target: {
          hostId: host.hostId,
          hostName: host.hostName,
          platform: host.platform,
          bot,
        },
      })
    }
  }

  if (matches.length === 0) throw new Error(`Bot ${clean} not found`)
  if (matches.length === 1) return matches[0]!

  const options = matches
    .map((m) =>
      m.kind === 'local'
        ? `@${m.bot.handle} (id=${m.bot.id}, host=local${localRef?.hostName ? ` "${localRef.hostName}"` : ''})`
        : `@${m.target.bot.handle} (id=${m.target.bot.id}, host="${m.target.hostId}" / "${m.target.hostName}")`,
    )
    .join('; ')
  throw new Error(
    `Bot "${clean}" matches multiple hosts: ${options}. Pass the "host" parameter (or the unique Bot id) to disambiguate.`,
  )
}

/** Parses and validates common `handoff_to_bot` arguments (excluding `bot` and `host`). */
export function parseHandoffCommonArgs(
  sessionId: string,
  o: Record<string, unknown>,
): {
  sessionId: string
  text: string
  contextSummary?: string
  title?: string
  mode?: string
} {
  if (typeof o.text !== 'string' || !o.text.trim()) throw new Error('text is required.')
  if (o.contextSummary !== undefined && typeof o.contextSummary !== 'string') {
    throw new Error('contextSummary must be a string.')
  }
  if (o.title !== undefined && typeof o.title !== 'string') {
    throw new Error('title must be a string.')
  }
  let mode: string | undefined
  if (o.mode !== undefined) {
    if (typeof o.mode !== 'string' || !o.mode.trim() || o.mode.trim().length > START_MODE_CHARS) {
      throw new Error(`mode must be a non-empty string (at most ${START_MODE_CHARS} characters).`)
    }
    mode = o.mode.trim()
  }
  return {
    sessionId,
    text: o.text.trim(),
    contextSummary: typeof o.contextSummary === 'string' ? o.contextSummary.trim() : undefined,
    ...(typeof o.title === 'string' && o.title.trim() ? { title: o.title.trim() } : {}),
    ...(mode ? { mode } : {}),
  }
}

/** Runs local or cross-host `handoff_to_bot`, preserving identical approval-card handling. */
export async function executeHandoffTool(params: {
  deps: CrossHostBotToolsLookup & {
    allowAgentHandoff(): boolean
    botIdOfSession(sessionId: string): string | null
    findByHandle(handle: string): BotView | null | Promise<BotView | null>
    get(botId: string): Promise<BotView>
    handoffAsk?(job: {
      botId: string
      sessionId: string
      text: string
      contextSummary?: string
      mode?: string
    }): Promise<BotTargetAccessCardDraft | null>
    remoteHandoffAsk?(job: RemoteHandoffCallParams): Promise<BotTargetAccessCardDraft | null>
    remoteHandoff?(
      job: RemoteHandoffCallParams,
    ): Promise<BotHandoffStarted & { hostId: string; hostName: string }>
  }
  callerSessionId: string
  effectiveSessionId: string
  isExternalCaller: boolean
  args: Record<string, unknown>
  readBotWorkTool: string
  okResult: (text: string, data?: Record<string, unknown>) => CallToolResult
  errResult: (text: string) => CallToolResult
  startLocal: (
    target: BotView,
    job: {
      botId: string
      sessionId: string
      text: string
      contextSummary?: string
      title?: string
      mode?: string
      allowedByOwner?: true
      allowedAlways?: true
    },
  ) => Promise<CallToolResult>
  withCard: (
    key: string,
    ask: BotTargetAccessCardDraft,
    targetName: string,
    onApproved: (extra: { allowedByOwner: true; allowedAlways?: true }) => Promise<CallToolResult>,
  ) => Promise<CallToolResult>
  followOpenCard: (key: string) => Promise<CallToolResult> | null
}): Promise<CallToolResult> {
  const { deps, callerSessionId, effectiveSessionId, isExternalCaller, args } = params
  if (!deps.allowAgentHandoff()) {
    throw new Error('Agent handoff to Bots is turned off in Settings.')
  }
  const resolved = await resolveHandoffTarget(deps, callerSessionId, args.bot, args.host)
  const targetBot = resolved.kind === 'local' ? resolved.bot : resolved.target.bot
  const ownBotId = deps.botIdOfSession(callerSessionId)
  if (ownBotId && ownBotId === targetBot.id) {
    throw new Error('A Bot cannot hand off work to itself.')
  }
  const common = parseHandoffCommonArgs(effectiveSessionId, args)
  if (resolved.kind === 'remote') {
    if (!deps.remoteHandoff) {
      throw new Error('Cross-host Bot handoff is unavailable on this host.')
    }
    const remoteJob: RemoteHandoffCallParams = { target: resolved.target, ...common }
    const key = `handoff:remote:${resolved.target.hostId}:${targetBot.id}:${JSON.stringify(common)}`
    const followed = params.followOpenCard(key)
    if (followed) return followed
    const ask = (await deps.remoteHandoffAsk?.(remoteJob)) ?? null
    const run = async (extra?: { allowedByOwner?: true; allowedAlways?: true }) =>
      formatRemoteHandoffResult(
        isExternalCaller,
        ownBotId,
        resolved.target,
        await deps.remoteHandoff!({ ...remoteJob, ...extra }),
        params.readBotWorkTool,
        params.okResult,
      )
    return ask ? params.withCard(key, ask, targetBot.name, (extra) => run(extra)) : run()
  }
  const job = { botId: targetBot.id, ...common }
  const key = `handoff:${JSON.stringify(job)}`
  const followed = params.followOpenCard(key)
  if (followed) return followed
  const ask = (await deps.handoffAsk?.(job)) ?? null
  return ask
    ? params.withCard(key, ask, targetBot.name, (extra) =>
        params.startLocal(targetBot, { ...job, ...extra }),
      )
    : params.startLocal(targetBot, job)
}

export function peerHandoffGuidance(botSessionId: string | null, hostId?: string): string {
  const host = hostId ? ` and host: "${hostId}"` : ''
  const followUp = botSessionId
    ? `While the job runs, use send_message with botSessionId as id${host} for follow-ups.`
    : 'The job is queued and has no session for follow-ups yet.'
  return (
    'The requestId belongs to the receiving Bot. Do not poll read_bot_work with it or the ' +
    `target botId. Wait for the automatic report here. ${followUp} ` +
    'After delivery, use handoff_to_bot for new work.'
  )
}

/** Formats the `handoff_to_bot` tool reply for a cross-host handoff. */
export function formatRemoteHandoffResult(
  isExternalCaller: boolean,
  ownBotId: string | null,
  target: RemoteHandoffTarget,
  res: BotHandoffStarted & { hostId: string; hostName: string },
  readBotWorkTool: string,
  okResult: (text: string, data?: Record<string, unknown>) => CallToolResult,
): CallToolResult {
  const payload: Record<string, unknown> = { ...res }
  if (target.bot.external) {
    const sent = `Sent to ${target.bot.name} (@${target.bot.handle}) on "${target.hostName}" (${target.hostId}), the user's account elsewhere.`
    return okResult(
      `${sent} Its answer comes back here as a report that wakes this session.`,
      payload,
    )
  }
  const where = res.botSessionId
    ? `It works on this job in a session of its own (${res.botSessionId} on host ${target.hostId}).`
    : 'The job waits in its queue and starts in a session of its own.'
  const handed = `Handed off to Bot "${target.bot.name}" (@${target.bot.handle}) on "${target.hostName}" (${target.hostId}). ${where}`
  if (!isExternalCaller && ownBotId) {
    const guidance = peerHandoffGuidance(res.botSessionId, target.hostId)
    return okResult(`${handed} ${guidance}`, { ...res, guidance })
  }
  const answer = isExternalCaller
    ? `Read its answer with ${readBotWorkTool}.`
    : `Its answer comes back here as a report that wakes this session. Send follow-ups for ` +
      `this job with send_message (host: "${target.hostId}") to that session while it works; a new job is a new hand-off.`
  return okResult(`${handed} ${answer}`, payload)
}
