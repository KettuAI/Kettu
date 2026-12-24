import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { HostPinScope } from '@shared/agent-host'
import {
  parseBotGroups,
  botGroupNamed,
  type BotGroup,
  type BotGroupsState,
  type BotPin,
} from '@shared/bot-groups'
import { MAX_PROJECT_GROUPS, normalizeReorderedGroups } from '@shared/project-groups'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import { JsonFile, type LogFn } from '../storage'
import { botGroupName } from '../validate/bot-groups'

/** What it needs of the Bot manager. */
export interface BotGroupsHost {
  readonly userDataPath: string
  readonly log: LogFn
  now?(): number
  load(): Promise<void>
  hasBot(botId: string): boolean
  changed(state: BotGroupsState): void
}

export function botGroupsFile(userDataPath: string, log: LogFn): JsonFile<BotGroupsState> {
  return new JsonFile<BotGroupsState>({
    file: path.join(userDataPath, 'state', 'bot-groups.json'),
    version: 1,
    migrations: {},
    parse: parseBotGroups,
    empty: () => ({ groups: [], members: {} }),
    serialize: (state) => ({ version: 1, ...state }),
    log,
  })
}

function groupIn(state: BotGroupsState, id: string): BotGroup {
  const group = state.groups.find((item) => item.id === id)
  if (!group) throw notFound(t('bot.groups.missing'))
  return group
}

/** The groups with one more, in the last place. */
function withGroup(groups: readonly BotGroup[], id: string, name: string): BotGroup[] {
  if (groups.length >= MAX_PROJECT_GROUPS) {
    throw invalidParams(t('bot.groups.tooMany', { max: MAX_PROJECT_GROUPS }))
  }
  return [...groups, { id, name, order: groups.length }]
}

/** The state with a Bot in a group, or in none with null; null when it is there already. */
function withMember(
  state: BotGroupsState,
  botId: string,
  groupId: string | null,
): BotGroupsState | null {
  if ((state.members[botId] ?? null) === groupId) return null
  const members = { ...state.members }
  if (groupId === null) delete members[botId]
  else members[botId] = groupId
  return { ...state, members }
}

/** The sidebar groups of the Bots that live on this computer. */
export class BotGroups {
  private readonly file: JsonFile<BotGroupsState>
  private state: BotGroupsState = { groups: [], members: {} }
  private reading: Promise<void> | null = null
  /** The changes in turn, so each starts from what the one before it left on disk. */
  private changing: Promise<unknown> = Promise.resolve()

  constructor(private readonly host: BotGroupsHost) {
    this.file = botGroupsFile(host.userDataPath, host.log)
  }

  private read(): Promise<void> {
    this.reading ??= this.file.load().then(
      (state) => {
        this.state = state
      },
      (error: unknown) => {
        this.reading = null
        throw error
      },
    )
    return this.reading
  }

  private view(): BotGroupsState {
    const pins: Record<string, BotPin> = {}
    if (this.state.pins) {
      for (const [botId, pin] of Object.entries(this.state.pins)) {
        pins[botId] = pin.pinScope === 'sidebar' ? { ...pin } : { pinnedAt: pin.pinnedAt }
      }
    }
    return {
      groups: this.state.groups.map((group) => ({ ...group })),
      members: { ...this.state.members },
      ...(Object.keys(pins).length > 0 ? { pins } : {}),
    }
  }

  private now(): number {
    return this.host.now ? this.host.now() : Date.now()
  }

  /**
   * Makes one change, on disk before the answer, so a group made just before Kettu quits is there
   * again. A change that cannot be written is refused and leaves the groups as they were. `edit`
   * gives null when there is nothing to change.
   */
  private change(edit: (state: BotGroupsState) => BotGroupsState | null): Promise<void> {
    const change = this.changing.then(async () => {
      const before = this.state
      const next = edit(before)
      if (!next) return
      if (this.file.readOnly) throw new HostError('unavailable', t('bot.groups.newer'))
      this.file.save(next)
      if (!(await this.file.flushWritten())) {
        // The file tries a failed write again by itself: this has it write the old groups instead.
        this.file.save(before)
        throw new HostError('unavailable', t('bot.groups.notSaved'))
      }
      this.state = next
      this.host.changed(this.view())
    })
    this.changing = change.catch(() => {})
    return change
  }

  async list(): Promise<BotGroupsState> {
    await this.read()
    return this.view()
  }

  /** Makes a group after the others, with the Bots named already in it. */
  async create(rawName: string, botIds: readonly string[] = []): Promise<BotGroup> {
    await Promise.all([this.host.load(), this.read()])
    const id = randomUUID()
    const name = botGroupName(rawName)
    await this.change((state) => {
      const members = { ...state.members }
      for (const botId of botIds) if (this.host.hasBot(botId)) members[botId] = id
      return { groups: withGroup(state.groups, id, name), members }
    })
    return { ...groupIn(this.state, id) }
  }

  async rename(id: string, rawName: string): Promise<BotGroup> {
    await this.read()
    const name = botGroupName(rawName)
    await this.change((state) => {
      const renamed = { ...groupIn(state, id), name }
      return { ...state, groups: state.groups.map((group) => (group.id === id ? renamed : group)) }
    })
    return { ...groupIn(this.state, id) }
  }

  /** Dissolves a group. Its Bots stay as they are, ungrouped. */
  async delete(id: string): Promise<void> {
    await this.read()
    await this.change((state) => {
      groupIn(state, id)
      return {
        ...state,
        groups: normalizeReorderedGroups(
          state.groups.filter((group) => group.id !== id),
          [],
        ),
        members: Object.fromEntries(
          Object.entries(state.members).filter(([, groupId]) => groupId !== id),
        ),
      }
    })
  }

  /** Pins or unpins a Bot group globally in the top Pinned section. */
  async pinGroup(id: string, pinned: boolean): Promise<BotGroup> {
    await this.read()
    await this.change((state) => {
      const target = groupIn(state, id)
      if (pinned) {
        if (target.pinnedAt !== undefined) return null
        const next = { ...target, pinnedAt: this.now() }
        return {
          ...state,
          groups: state.groups.map((group) => (group.id === id ? next : group)),
        }
      }
      if (target.pinnedAt === undefined) return null
      const next = { ...target }
      delete next.pinnedAt
      return {
        ...state,
        groups: state.groups.map((group) => (group.id === id ? next : group)),
      }
    })
    return { ...groupIn(this.state, id) }
  }

  /** Pins or unpins a Bot on its computer (`'global'`) or globally (`'sidebar'`). */
  async pinBot(botId: string, pinned: boolean, scope: HostPinScope = 'global'): Promise<void> {
    await Promise.all([this.host.load(), this.read()])
    await this.change((state) => {
      this.requireBot(botId)
      const current = state.pins?.[botId]
      if (!pinned) {
        if (!current) return null
        const pins = { ...state.pins }
        delete pins[botId]
        const next: BotGroupsState = { groups: state.groups, members: state.members }
        if (Object.keys(pins).length > 0) next.pins = pins
        return next
      }
      const nextScope = scope === 'sidebar' ? ('sidebar' as const) : undefined
      if (current && current.pinScope === nextScope) return null
      const pin: BotPin = nextScope
        ? { pinnedAt: this.now(), pinScope: 'sidebar' }
        : { pinnedAt: this.now() }
      return { ...state, pins: { ...state.pins, [botId]: pin } }
    })
  }

  async reorder(ids: readonly string[]): Promise<BotGroup[]> {
    await this.read()
    await this.change((state) => ({
      ...state,
      groups: normalizeReorderedGroups(state.groups, ids),
    }))
    return this.view().groups
  }

  /** Puts a Bot into a group, or takes it out with null. */
  async assign(botId: string, groupId: string | null): Promise<void> {
    await Promise.all([this.host.load(), this.read()])
    await this.change((state) => {
      this.requireBot(botId)
      if (groupId !== null) groupIn(state, groupId)
      return withMember(state, botId, groupId)
    })
  }

  private requireBot(botId: string): void {
    if (!this.host.hasBot(botId)) throw notFound(`Bot ${botId} not found`)
  }

  /** The name of a Bot's group, which goes along when the Bot moves to another computer. */
  async nameFor(botId: string): Promise<string | null> {
    await this.read()
    const groupId = this.state.members[botId]
    return this.state.groups.find((group) => group.id === groupId)?.name ?? null
  }

  /** Puts a Bot that moved in into the group of that name, made when there is none yet. */
  async join(botId: string, rawName: string): Promise<void> {
    await Promise.all([this.host.load(), this.read()])
    await this.change((state) => {
      this.requireBot(botId)
      const known = botGroupNamed(state, rawName)
      if (known) return withMember(state, botId, known.id)
      const id = randomUUID()
      const groups = withGroup(state.groups, id, botGroupName(rawName))
      return withMember({ ...state, groups }, botId, id)
    })
  }

  /** Forgets a Bot that was deleted or moved away. Its group stays, empty or not. */
  async forget(botId: string): Promise<void> {
    await this.read()
    await this.change((state) => {
      const nextMemberState = withMember(state, botId, null)
      const hadPin = Boolean(state.pins?.[botId])
      if (!nextMemberState && !hadPin) return null
      const base = nextMemberState ?? state
      if (!hadPin) return base
      const pins = { ...base.pins }
      delete pins[botId]
      const next: BotGroupsState = { groups: base.groups, members: base.members }
      if (Object.keys(pins).length > 0) next.pins = pins
      return next
    })
  }
}
