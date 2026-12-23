import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  parseBotGroups,
  botGroupNamed,
  type BotGroup,
  type BotGroupsState,
} from '@shared/bot-groups'
import { MAX_PROJECT_GROUPS, normalizeReorderedGroups } from '@shared/project-groups'
import { invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import { JsonFile, type LogFn } from '../storage'
import { botGroupName } from '../validate/bot-groups'

/** What it needs of the Bot manager. */
export interface BotGroupsHost {
  readonly userDataPath: string
  readonly log: LogFn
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

/** The sidebar groups of the Bots that live on this computer. */
export class BotGroups {
  private readonly file: JsonFile<BotGroupsState>
  private state: BotGroupsState = { groups: [], members: {} }
  private reading: Promise<void> | null = null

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
    return {
      groups: this.state.groups.map((group) => ({ ...group })),
      members: { ...this.state.members },
    }
  }

  private async commit(next: BotGroupsState): Promise<BotGroupsState> {
    this.state = next
    const view = this.view()
    this.host.changed(view)
    this.file.save(next)
    // On disk before the answer, so a group made just before Kettu quits is there again.
    await this.file.flushWritten()
    return view
  }

  private group(id: string): BotGroup {
    const group = this.state.groups.find((item) => item.id === id)
    if (!group) throw notFound(t('bot.groups.missing'))
    return group
  }

  async list(): Promise<BotGroupsState> {
    await this.read()
    return this.view()
  }

  /** Makes a group after the others, with the Bots named already in it. */
  async create(rawName: string, botIds: readonly string[] = []): Promise<BotGroup> {
    await Promise.all([this.host.load(), this.read()])
    const name = botGroupName(rawName)
    if (this.state.groups.length >= MAX_PROJECT_GROUPS) {
      throw invalidParams(t('bot.groups.tooMany', { max: MAX_PROJECT_GROUPS }))
    }
    const group = { id: randomUUID(), name, order: this.state.groups.length }
    const members = { ...this.state.members }
    for (const botId of botIds) if (this.host.hasBot(botId)) members[botId] = group.id
    await this.commit({ groups: [...this.state.groups, group], members })
    return { ...group }
  }

  async rename(id: string, rawName: string): Promise<BotGroup> {
    await this.read()
    const name = botGroupName(rawName)
    const renamed = { ...this.group(id), name }
    await this.commit({
      ...this.state,
      groups: this.state.groups.map((group) => (group.id === id ? renamed : group)),
    })
    return { ...renamed }
  }

  /** Dissolves a group. Its Bots stay as they are, ungrouped. */
  async delete(id: string): Promise<void> {
    await this.read()
    this.group(id)
    const members = Object.entries(this.state.members).filter(([, groupId]) => groupId !== id)
    await this.commit({
      groups: normalizeReorderedGroups(
        this.state.groups.filter((group) => group.id !== id),
        [],
      ),
      members: Object.fromEntries(members),
    })
  }

  async reorder(ids: readonly string[]): Promise<BotGroup[]> {
    await this.read()
    const { groups } = await this.commit({
      ...this.state,
      groups: normalizeReorderedGroups(this.state.groups, ids),
    })
    return groups
  }

  /** Puts a Bot into a group, or takes it out with null. */
  async assign(botId: string, groupId: string | null): Promise<void> {
    await Promise.all([this.host.load(), this.read()])
    if (!this.host.hasBot(botId)) throw notFound(`Bot ${botId} not found`)
    if (groupId !== null) this.group(groupId)
    if ((this.state.members[botId] ?? null) === groupId) return
    await this.commit({ ...this.state, members: this.without(botId, groupId) })
  }

  private without(botId: string, groupId: string | null): Record<string, string> {
    const members = { ...this.state.members }
    if (groupId === null) delete members[botId]
    else members[botId] = groupId
    return members
  }

  /** The name of a Bot's group, which goes along when the Bot moves to another computer. */
  async nameFor(botId: string): Promise<string | null> {
    await this.read()
    const groupId = this.state.members[botId]
    return this.state.groups.find((group) => group.id === groupId)?.name ?? null
  }

  /** Puts a Bot that moved in into the group of that name, made when there is none yet. */
  async join(botId: string, name: string): Promise<void> {
    await this.read()
    const group = botGroupNamed(this.state, name) ?? (await this.create(name))
    await this.assign(botId, group.id)
  }

  /** Forgets a Bot that was deleted or moved away. Its group stays, empty or not. */
  async forget(botId: string): Promise<void> {
    await this.read()
    if (this.state.members[botId] === undefined) return
    await this.commit({ ...this.state, members: this.without(botId, null) })
  }
}
