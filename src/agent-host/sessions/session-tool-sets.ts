// Which skills and servers of the library a session gets: an ordinary one those for all sessions,
// one of a Bot, or started from one, the Bot's set. The Bot's list is read as each session starts,
// so a change needs no copy to follow; only work sent from another computer brings its own.

import {
  botToolSet,
  botToolTitle,
  isPlainToolSet,
  resolveBotTools,
  type BotCarry,
  type BotToolFields,
  type BotToolSet,
  type BotToolLibrary,
} from '@shared/bot-tools'
import type { SessionRecord } from '../storage'

type Linked = Pick<SessionRecord, 'bot' | 'startedBy' | 'parentId' | 'remoteStartedBy'>

/** The Bot session a session belongs to: itself, or the one it was started from. */
export function botSessionAbove(
  record: Pick<SessionRecord, 'bot' | 'startedBy' | 'parentId'>,
  find: (sessionId: string) => SessionRecord | undefined,
): SessionRecord | null {
  const seen = new Set<string>()
  let at: typeof record | undefined = record
  while (at) {
    if (at.bot) return at as SessionRecord
    const id: string | null = at.startedBy ?? at.parentId
    if (!id || seen.has(id)) return null
    seen.add(id)
    at = find(id)
  }
  return null
}

/**
 * The project whose choice of skills and servers a session follows: the one it belongs to, also
 * while it works in another folder of that project.
 */
export function toolProject(record: Pick<SessionRecord, 'projectPath' | 'projectOwner'>): string {
  return record.projectOwner ?? record.projectPath
}

export interface SessionToolSetsDeps {
  library(): BotToolLibrary
  /** A Bot of this computer, undefined for one of another or one that is gone. */
  bot(botId: string): BotToolFields | undefined
  /** The Bot session a session belongs to, itself or one it was started from. */
  botAbove(record: Linked): SessionRecord | null
  /** What a listed server still waits for, so signing in counts as a change of the set. */
  ready(serverId: string): string
}

export class SessionToolSets {
  constructor(private readonly deps: SessionToolSetsDeps) {}

  /** The set of the Bot a session belongs to; null for one that gets what every session gets. */
  setOf(record: Linked | null | undefined): BotToolSet | null {
    if (!record) return null
    const owner = this.deps.botAbove(record)
    if (!owner?.bot) return record.remoteStartedBy?.tools ?? null
    if (owner.botTools) return owner.botTools
    const bot = this.deps.bot(owner.bot.botId)
    if (!bot) return null
    const set = botToolSet(bot)
    return isPlainToolSet(set) ? null : set
  }

  carryOf(record: Linked | null | undefined): BotCarry | null {
    const set = this.setOf(record)
    return set && resolveBotTools(set, this.deps.library())
  }

  /** Whether the agent is to leave out what the user installed in it themselves. */
  leavesOwnOut(record: Linked): boolean {
    return this.setOf(record)?.installed === false
  }

  /** What a Bot's session adds to the digest of what its agent started with. */
  printOf(carry: BotCarry | null): unknown[] {
    if (!carry) return []
    return [carry.installed, [...carry.mcp].sort().map((id) => [id, this.deps.ready(id)])]
  }

  /** What the record of work sent here keeps of the set it came with. */
  arrived(tools: BotToolSet): Pick<SessionRecord, 'botTools' | 'missingBotTools'> {
    const { missing } = resolveBotTools(tools, this.deps.library())
    return {
      botTools: tools,
      ...(missing.length > 0 ? { missingBotTools: missing.map(botToolTitle) } : {}),
    }
  }

  /** Resolves arrived tool metadata from either Bot work (`botTools`) or a remote step (`remoteStartedBy.tools`). */
  arrivedFromCreate(params: {
    botTools?: BotToolSet
    remoteStartedBy?: { tools?: BotToolSet }
  }): Pick<SessionRecord, 'botTools' | 'missingBotTools'> | undefined {
    if (params.botTools) return this.arrived(params.botTools)
    const remoteTools = params.remoteStartedBy?.tools
    if (!remoteTools) return undefined
    const { missing } = resolveBotTools(remoteTools, this.deps.library())
    if (missing.length === 0) return undefined
    return {
      missingBotTools: missing.map((item) => (item.byName ? item.name : botToolTitle(item))),
    }
  }
}

/** What a work or step session is told of the items its computer does not have; null when it has all. */
export function missingToolsNote(
  missing: readonly string[] | undefined,
  owner: 'bot' | 'step' = 'bot',
): string | null {
  if (!missing || missing.length === 0) return null
  const whose = owner === 'step' ? "the step's" : "the Bot's"
  return (
    `This computer does not have some of ${whose} skills or MCP servers: ${missing.join(', ')}. ` +
    'Work without them, and say so in your report if the work needed one.'
  )
}
