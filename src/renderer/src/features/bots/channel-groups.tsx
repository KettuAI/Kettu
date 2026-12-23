// The groups, or repositories, a Bot's own bot was mentioned in: the ones asking to be let in first,
// then each joined one with its chats and, on a channel with roles, who may call it there.

import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown01Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { BOT_VIEW_CHANNEL_GROUPS, botHasMoreChats } from '@shared/bot-paging'
import {
  botChannelConnection,
  botChats,
  type BotChannelGroupState,
  type BotChannelGroupView,
  type BotChannelView,
  type BotChat,
  type BotView,
} from '@shared/bots'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Dialog } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { IconAction, SetButton } from '@renderer/features/settings/controls'
import { EmptyRow, ItemLine, ItemRow } from '@renderer/features/settings/rows'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { useBotChannelGroups } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { closeBotManage } from '@renderer/stores/view'
import { GroupAccessDialog } from './channel-access'
import { ChannelMark } from './channel-mark'
import { hasOwnAccess, type EntryRoles } from './channel-roles'
import { PlainRow, Section } from './entry-rows'
import { LoadOlder } from './load-older'

/** How many groups show before the row that shows the rest. */
const FIRST_GROUPS = 8

const NO_GROUPS: readonly BotChannelGroupView[] = []

const STATE_ORDER: Record<BotChannelGroupState, number> = { asking: 0, joined: 1, declined: 2 }

/** The open chats of a channel by the platform's chat id, which topics and issues share. */
function chatsByGroup(bot: BotView, channelKey: string): Map<string, BotChat[]> {
  const out = new Map<string, BotChat[]>()
  for (const chat of botChats(bot)) {
    if (chat.kind !== 'channel' || chat.archived || chat.channel?.channelKey !== channelKey)
      continue
    const chats = out.get(chat.channel.chatId)
    if (chats) chats.push(chat)
    else out.set(chat.channel.chatId, [chat])
  }
  return out
}

export function GroupsSection({
  bot,
  channel,
  entry = null,
}: {
  bot: BotView
  channel: BotChannelView
  /** Who may call it; null on a host from before roles, whose groups have nothing of their own. */
  entry?: EntryRoles | null
}) {
  const { t } = useTranslation('bots')
  const { channelKey } = channel
  const [all, setAll] = useState(false)
  const [editing, setEditing] = useState<BotChannelGroupView | null>(null)
  const chats = useMemo(() => chatsByGroup(bot, channelKey), [bot, channelKey])
  const latest = botChannelConnection(channel, bot.id)?.groups ?? NO_GROUPS
  const { items, load, drop } = useBotChannelGroups(bot, channelKey, latest)
  // A Bot with very many chats has only the latest here; a page of groups brings the one of each.
  const partial = botHasMoreChats(bot, 'open')
  const loaded = useRef('')
  useEffect(() => {
    const owner = `${bot.id}\n${channelKey}`
    if (!partial || !load || loaded.current === owner) return
    loaded.current = owner
    load().catch(() => {
      loaded.current = ''
    })
  }, [bot.id, channelKey, partial, load])
  const groups = [...items].sort(
    (a, b) =>
      STATE_ORDER[a.state] - STATE_ORDER[b.state] || (b.lastAt ?? b.at) - (a.lastAt ?? a.at),
  )
  const asking = groups.filter((group) => group.state === 'asking').length
  const shown = all ? groups : groups.slice(0, Math.max(FIRST_GROUPS, asking))
  // The view carries only the latest of very many, so their number is not known yet.
  const more = load !== null && latest.length >= BOT_VIEW_CHANNEL_GROUPS
  const repos = channel.capabilities.scopes === true
  return (
    <Section
      label={repos ? t('channel.reposTitle') : t('channel.groupsTitle')}
      count={groups.length > FIRST_GROUPS && !more ? groups.length : undefined}
      foot={
        groups.length > 0 &&
        (repos ? t('channel.reposFoot') : t('channel.groupsFoot', { name: bot.name }))
      }
      scrolls={all}
    >
      {groups.length === 0 && (
        <div className="k-row">
          <EmptyRow
            title={repos ? t('channel.reposEmpty') : t('channel.groupsEmpty')}
            hint={
              repos
                ? t('channel.reposEmptyHint', { name: bot.name })
                : t('channel.groupsEmptyHint', { name: bot.name })
            }
          />
        </div>
      )}
      {shown.map((group) => (
        <GroupRow
          key={group.chatId}
          bot={bot}
          channel={channel}
          entry={entry}
          group={group}
          chats={chats.get(group.chatId) ?? []}
          partial={partial}
          onOpen={() => setEditing(group)}
          onRemoved={() => drop(group.chatId)}
        />
      ))}
      {all && load && <LoadOlder load={load} scroller=".ui-sg-card" />}
      {shown.length < groups.length && (
        <div className="k-row">
          <button type="button" className="kbg-add__row" onClick={() => setAll(true)}>
            <span className="kbg-add__fill" aria-hidden />
            <Icon icon={ArrowDown01Icon} size={15} />
            {more ? t('channel.showMore') : t('channel.showAll', { count: groups.length })}
          </button>
        </div>
      )}
      <Dialog open={editing !== null} onOpenChange={(next) => !next && setEditing(null)}>
        {editing && entry && (
          <GroupAccessDialog
            bot={bot}
            channel={channel}
            entry={entry}
            group={editing}
            onClose={() => setEditing(null)}
          />
        )}
      </Dialog>
    </Section>
  )
}

function GroupRow({
  bot,
  channel,
  entry,
  group,
  chats,
  partial,
  onOpen,
  onRemoved,
}: {
  bot: BotView
  channel: BotChannelView
  entry: EntryRoles | null
  group: BotChannelGroupView
  chats: readonly BotChat[]
  /** Whether there may be more chats than `chats`. */
  partial: boolean
  onOpen: () => void
  onRemoved: () => void
}) {
  const { t } = useTranslation('bots')
  const { channelKey } = channel
  const answer = useBotsStore((s) => s.answerChannelGroup)
  const removeGroup = useBotsStore((s) => s.removeChannelGroup)
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const showChat = useBotsStore((s) => s.showChat)
  const home = useBotsStore((s) => s.homes[bot.id] ?? null)
  const latest = chats.reduce<BotChat | undefined>(
    (last, chat) => (last && last.updatedAt >= chat.updatedAt ? last : chat),
    undefined,
  )
  const agentId = useSessionsStore((s) =>
    latest?.sessionId ? s.byId[latest.sessionId]?.agentId : undefined,
  )
  const now = useNow()
  const [busy, setBusy] = useState(false)
  const act = async (run: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await run()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }
  const join = (joined: boolean) => void act(() => answer(bot.id, channelKey, group.chatId, joined))
  const own = !!entry && hasOwnAccess(bot, channelKey, entry, group.chatId)
  // A group that comes back later starts as the channel, not with what it was allowed before.
  const remove = () =>
    act(async () => {
      if (own) await bindChannel(bot.id, channelKey, { chatAccess: { [group.chatId]: null } })
      await removeGroup(bot.id, channelKey, group.chatId)
      onRemoved()
    })
  const mark = <ChannelMark channel={channel} size={16} />
  const removeButton = (
    <IconAction
      label={t('channel.remove', { group: group.title })}
      icon={Cancel01Icon}
      danger
      disabled={busy}
      onClick={() => void remove()}
    />
  )

  if (group.state !== 'joined') {
    const asks = group.state === 'asking'
    return (
      <PlainRow
        lead={mark}
        name={group.title}
        line={
          asks
            ? t('channel.groupAsking', { text: group.ask?.text ?? '' })
            : t('channel.groupDeclined', { name: bot.name })
        }
      >
        <span className="kbm-pair">
          {asks && (
            <SetButton disabled={busy} onClick={() => join(false)}>
              {t('channel.decline')}
            </SetButton>
          )}
          <SetButton
            variant={asks ? 'primary' : 'secondary'}
            disabled={busy}
            onClick={() => join(true)}
          >
            {t('channel.join')}
          </SetButton>
          {!asks && removeButton}
        </span>
      </PlainRow>
    )
  }

  // A number and its unit stay on one line.
  const last = mediumAgo(group.lastAt ?? group.at, now).replaceAll(' ', '\u00a0')
  const line = [
    ...(entry ? [own ? t('channel.groupOwn') : t('channel.groupSameShort')] : []),
    ...(chats.length > 0 && !partial ? [t('channel.groupChats', { count: chats.length })] : []),
    chats.length > 0 || partial ? t('channel.groupLast', { when: last }) : t('channel.groupNoChat'),
  ].join(' · ')
  const controls = (
    <span className="kbm-pair">
      {agentId && (
        <span className="flex items-center gap-1.5 text-control text-secondary">
          <AgentMark agent={agentId} size={14} hostId={home} />
          {agentName(agentId, home)}
        </span>
      )}
      {latest && (
        <SetButton
          onClick={() => {
            closeBotManage()
            showChat(bot.id, latest.id)
          }}
        >
          {t('channel.openChat')}
        </SetButton>
      )}
      {removeButton}
    </span>
  )
  if (!entry) {
    return (
      <PlainRow lead={mark} name={group.title} line={line}>
        {controls}
      </PlainRow>
    )
  }
  return (
    <div className="k-row">
      <ItemRow
        item={`group:${group.chatId}`}
        label={t('channel.groupAccessTitle', { group: group.title })}
        tile={mark}
        name={group.title}
        right={controls}
        // With no chat to open there is room beside its words however narrow the page is.
        className={latest ? undefined : 'kbc-row'}
        onOpen={onOpen}
      >
        <ItemLine wrap>{line}</ItemLine>
      </ItemRow>
    </div>
  )
}
