// The conversations of an external Bot under All on its strip: the ones open in Kettu, then what
// else the account has. One of those is only opened here, and archiving one leaves it over there.

import { useCallback, useMemo, useState, type ReactNode } from 'react'
import {
  Archive03Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  Clock01Icon,
  Copy01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { botChatCount, botHasMoreChats } from '@shared/bot-paging'
import { botChats, type BotChat, type BotView } from '@shared/bots'
import { copyableSessionId } from '@shared/copy-session-id'
import { EXTERNAL_NAMES, externalPlace, type ExternalProvider } from '@shared/external-bots'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { copySessionId } from '@renderer/lib/clipboard'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { loadOlderBotChats } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { openExternalConversation, useExternalConversations } from '@renderer/stores/external-bots'
import { closeBotManage } from '@renderer/stores/view'
import { ChatLead, ChatMenuTitle } from '../bot-chat-parts'
import type { ChatState } from '../chat-titles'
import { LoadOlder } from '../load-older'

const FIRST_SHOWN = 5
const MORE_SHOWN = 10

export function ExternalChatsMenu({
  bot,
  provider,
  chats,
  shown,
  states,
  onArchive,
}: {
  bot: BotView
  provider: ExternalProvider
  /** The open ones, the main conversation first. */
  chats: readonly BotChat[]
  shown: BotChat
  states: Record<string, ChatState>
  onArchive: (chat: BotChat) => void
}) {
  const { t } = useTranslation(['bots', 'sidebar'])
  const [open, setOpen] = useState(false)
  const [limit, setLimit] = useState(FIRST_SHOWN)
  const showChat = useBotsStore((s) => s.showChat)
  const restoreChat = useBotsStore((s) => s.restoreChat)
  const now = useNow()
  const name = EXTERNAL_NAMES[provider]
  const listed = useExternalConversations(bot.id, `${open} ${bot.externalState?.state ?? ''}`)
  const archived = useMemo(
    () =>
      botChats(bot)
        .filter((chat) => chat.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [bot],
  )
  const others = useMemo(() => {
    const here = new Set(botChats(bot).flatMap((chat) => chat.external?.id ?? []))
    return listed
      .filter((one) => one.chatId === null && !here.has(one.id))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  }, [bot, listed])
  const loadArchived = useCallback(() => loadOlderBotChats(bot.id, 'archived'), [bot.id])
  const rest = others.length - limit
  const fail = (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' })
  const place = externalPlace(bot, shown)
  const shownEmpty = shown.sessionId === null

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        if (next) setLimit(FIRST_SHOWN)
        setOpen(next)
      }}
    >
      <DropdownMenuTrigger render={<button type="button" className="kbw-chats__end" />}>
        <Glyph icon={Clock01Icon} size={13} />
        <span className="kbw-chats__all">
          {t('chats.all', { count: chats.length + others.length })}
        </span>
        <Glyph icon={ArrowDown01Icon} size={12} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={6}
        className="min-w-[calc(280px*var(--ui-scale))] max-w-[min(360px*var(--ui-scale),calc(100vw-16px))]"
      >
        <div
          data-chat-list=""
          className="max-h-[min(calc(440px*var(--ui-scale)),60vh)] overflow-y-auto"
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('external.chats.open')}</DropdownMenuLabel>
            {chats.map((chat) => {
              const main = externalPlace(bot, chat) === 'main'
              const at = states[chat.id]?.at ?? chat.updatedAt
              return (
                <DropdownMenuItem
                  key={chat.id}
                  className={cn(chat.id === shown.id && 'bg-(--bg-selected)')}
                  onClick={() => {
                    closeBotManage()
                    showChat(bot.id, chat.id)
                  }}
                >
                  <RowLead>
                    <ChatLead
                      chat={chat}
                      isDefault={main}
                      selected={chat.id === shown.id}
                      state={states[chat.id]}
                    />
                  </RowLead>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <ChatMenuTitle chat={chat} />
                    {main && (
                      <span className="truncate text-caption text-tertiary">
                        {t('external.chats.mainHint', { handle: bot.handle })}
                      </span>
                    )}
                  </div>
                  {chat.sessionId !== null && <RowTime at={at} now={now} />}
                </DropdownMenuItem>
              )
            })}
          </DropdownMenuGroup>
          {others.length > 0 && (
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t('external.chats.others', { name })}</DropdownMenuLabel>
              {others.slice(0, limit).map((one) => (
                <DropdownMenuItem
                  key={one.id}
                  onClick={() => {
                    closeBotManage()
                    void openExternalConversation(bot.id, one.id).catch(fail)
                  }}
                >
                  <RowLead />
                  <span className="min-w-0 flex-1 truncate text-primary">
                    {one.title || t('chats.untitled')}
                  </span>
                  {one.updatedAt !== null && <RowTime at={one.updatedAt} now={now} />}
                </DropdownMenuItem>
              ))}
              {rest > 0 && (
                <DropdownMenuItem
                  closeOnClick={false}
                  onClick={() => setLimit((n) => n + MORE_SHOWN)}
                >
                  <RowLead>
                    <Glyph icon={ArrowDown01Icon} size={15} />
                  </RowLead>
                  <span className="min-w-0 flex-1 truncate">
                    {t('external.chats.older', { count: Math.min(rest, MORE_SHOWN) })}
                  </span>
                </DropdownMenuItem>
              )}
            </DropdownMenuGroup>
          )}
        </div>
        <DropdownMenuSeparator />
        {copyableSessionId(shown) !== null && (
          <DropdownMenuItem onClick={() => copySessionId(shown)}>
            <MenuGlyph icon={Copy01Icon} />
            <span className="min-w-0 flex-1 truncate">{t('sidebar:row.copySessionId')}</span>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          disabled={place === 'main' && !shownEmpty}
          onClick={() => onArchive(shown)}
        >
          <MenuGlyph icon={shownEmpty && place !== 'main' ? Cancel01Icon : Archive03Icon} />
          <span className="min-w-0 flex-1 truncate">
            {shownEmpty && place !== 'main' ? t('chats.closeEmpty') : t('chats.archiveThis')}
          </span>
        </DropdownMenuItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={archived.length === 0}>
            <MenuGlyph icon={Archive03Icon} />
            <span className="min-w-0 flex-1 truncate">{t('chats.archived')}</span>
            <span className="text-caption text-tertiary tabular-nums">
              {botChatCount(bot, 'archived')}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-[calc(240px*var(--ui-scale))] max-w-[min(320px*var(--ui-scale),calc(100vw-16px))]">
            {archived.map((chat) => (
              <DropdownMenuItem
                key={chat.id}
                onClick={() => {
                  closeBotManage()
                  void restoreChat(bot.id, chat.id).catch(fail)
                }}
              >
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <ChatMenuTitle chat={chat} />
                  <span className="truncate text-caption text-tertiary">{t('chats.restore')}</span>
                </div>
                <RowTime at={chat.updatedAt} now={now} />
              </DropdownMenuItem>
            ))}
            {botHasMoreChats(bot, 'archived') && (
              <LoadOlder load={loadArchived} scroller='[data-slot="dropdown-menu-sub-content"]' />
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <p className="px-2 pt-1.5 pb-1 text-caption leading-4 text-tertiary">
          {t('external.chats.archiveNote', { name })}
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function RowLead({ children }: { children?: ReactNode }) {
  return <span className="grid w-4 shrink-0 place-items-center text-tertiary">{children}</span>
}

function RowTime({ at, now }: { at: number; now: number }) {
  return (
    <span className="shrink-0 text-caption text-tertiary tabular-nums" title={fullTime(at)}>
      {mediumAgo(at, now)}
    </span>
  )
}
