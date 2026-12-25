// The groups and private chats each channel connection knows, kept in the Bots' database so that a
// message writes its own row. The channels' file keeps the latest of them, and every one the
// database has not taken yet.

import { botPageOf, type BotPageCursor } from '@shared/bot-paging'
import type { BotRecords } from '../bot-records'
import type { DmPeer, OwnerDmChat, StoredConnection, StoredGroup } from './manager'

export type ChannelLists = Pick<BotRecords, 'readLists' | 'saveList' | 'removeList'>

/** Without a database everything stays in the file. */
export const NO_CHANNEL_LISTS: ChannelLists = {
  readLists: async () => new Map(),
  saveList: async (_kind, _owner, entries) => new Set(entries.map((entry) => entry.id)),
  removeList: async () => {},
}

/** Groups and private chats of a connection the file has while the host runs. */
const RECENT_PLACES = 20
/** And when it is left for an older version, which keeps no more. */
const OLDER_GROUPS = 200
const OLDER_PEERS = 500

export const groupTime = (group: Pick<StoredGroup, 'at' | 'lastAt'>): number =>
  group.lastAt ?? group.at

const groupCursor = ([chatId, group]: [string, StoredGroup]): BotPageCursor => ({
  at: groupTime(group),
  id: chatId,
})

/** A connection's groups, the last mentioned first: one page, and where the next one starts. */
export function groupPage(
  groups: Readonly<Record<string, StoredGroup>>,
  before: BotPageCursor | null,
  limit: number,
): { groups: [string, StoredGroup][]; before: BotPageCursor | null } {
  const page = botPageOf(Object.entries(groups), groupCursor, before, limit)
  return { groups: page.items, before: page.before }
}

/** The groups a view carries: every one that waits for the owner, and the last mentioned. */
export function shownGroups(
  groups: Readonly<Record<string, StoredGroup>>,
  limit: number,
): [string, StoredGroup][] {
  const latest = new Set(groupPage(groups, null, limit).groups.map(([chatId]) => chatId))
  return Object.entries(groups).filter(
    ([chatId, group]) => group.state === 'asking' || latest.has(chatId),
  )
}

export class ChannelPlaces {
  /** Connections whose lists were saved, so a removed one takes its lists with it. */
  private readonly owners = new Set<string>()

  constructor(
    private readonly lists: ChannelLists,
    private readonly parseGroup: (raw: unknown, chatId: string) => StoredGroup | null,
    private readonly parsePeer: (raw: unknown) => DmPeer | null,
  ) {}

  /** Puts what the database has to what the file held; of one both have, the later stays. */
  async restore(
    connections: Map<string, StoredConnection>,
    dms: Map<string, OwnerDmChat>,
  ): Promise<void> {
    if (connections.size > 0) {
      const groupLists = await this.lists.readLists('channel_group', (raw, chatId) => {
        const group = this.parseGroup(raw, chatId)
        return group && { chatId, group }
      })
      for (const [id, conn] of connections) {
        const saved = groupLists.get(id)
        if (!saved) continue
        const groups: Record<string, StoredGroup> = {}
        for (const { chatId, group } of saved) {
          const other = conn.groups[chatId]
          groups[chatId] = other && groupTime(other) >= groupTime(group) ? other : group
        }
        connections.set(id, { ...conn, groups: { ...conn.groups, ...groups } })
      }
    }
    if (dms.size > 0) {
      const peerLists = await this.lists.readLists('channel_peer', this.parsePeer)
      for (const [key, dm] of dms) {
        const saved = peerLists.get(key)
        if (!saved) continue
        const inFile = new Map((dm.peers ?? []).map((peer) => [peer.chatId, peer]))
        for (const peer of saved) {
          const other = inFile.get(peer.chatId)
          if (!other || (other.at ?? 0) < (peer.at ?? 0)) inFile.set(peer.chatId, peer)
        }
        const peers = [...inFile.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
        dms.set(key, { ...dm, peers })
      }
    }
  }

  /** Saves what changed and gives the connections and private chats as the file has them. */
  async save(
    connections: ReadonlyMap<string, StoredConnection>,
    dms: ReadonlyMap<string, OwnerDmChat>,
    forOlder = false,
  ): Promise<{
    connections: Record<string, StoredConnection>
    dms: Record<string, OwnerDmChat>
  }> {
    const out = {
      connections: {} as Record<string, StoredConnection>,
      dms: {} as Record<string, OwnerDmChat>,
    }
    for (const [id, conn] of connections) {
      this.owners.add(id)
      const all = Object.entries(conn.groups)
      const unsaved = await this.lists.saveList(
        'channel_group',
        id,
        all.map(([chatId, group]) => ({ id: chatId, at: groupTime(group), value: group })),
      )
      const recent = new Set(
        groupPage(conn.groups, null, forOlder ? OLDER_GROUPS : RECENT_PLACES).groups.map(
          ([chatId]) => chatId,
        ),
      )
      const kept = all.filter(([chatId]) => recent.has(chatId) || unsaved.has(chatId))
      out.connections[id] = { ...conn, groups: Object.fromEntries(kept) }
    }
    for (const [key, dm] of dms) {
      this.owners.add(key)
      const all = dm.peers ?? []
      const unsaved = await this.lists.saveList(
        'channel_peer',
        key,
        all.map((peer) => ({ id: peer.chatId, at: peer.at ?? 0, value: peer })),
      )
      const first = all.length - (forOlder ? OLDER_PEERS : RECENT_PLACES)
      const kept = all.filter((peer, at) => at >= first || unsaved.has(peer.chatId))
      out.dms[key] = { ...dm, ...(dm.peers ? { peers: kept } : {}) }
    }
    for (const owner of this.owners) {
      if (connections.has(owner) || dms.has(owner)) continue
      this.owners.delete(owner)
      await this.lists.removeList('channel_group', owner)
      await this.lists.removeList('channel_peer', owner)
    }
    return out
  }
}
