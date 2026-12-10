// A job handed to a Bot, as two cards in the thread that handed it: the ticket when it goes out,
// and what came back (the result, its files and how long it took). Both are drawn as the same cards
// as a chat's receipts and notices.

import {
  AlertCircleIcon,
  File02Icon,
  Image01Icon,
  SquareLock01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { botChatOfSession, type BotAvatar as BotAvatarSpec } from '@shared/bots'
import type { BotHandoffEntry, FromHandoff, FromHandoffFile } from '@shared/thread'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { Glyph } from '@renderer/features/shell/glyph'
import { bytes, runningFor } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { openBotSpaceFile } from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { openBot } from '@renderer/stores/view'
import { Markdown } from '../markdown'
import { TurnDots } from '../turn-dots'
import './bot-cards.css'

const IMAGE = /\.(png|jpe?g|gif|webp|svg|heic|avif)$/i

function fallbackAvatar(name: string): BotAvatarSpec {
  return { kind: 'monogram', text: [...(name.trim() || 'B')][0]!, palette: 'slate' }
}

/** The ticket of a job handed to a Bot: who took it, what it is and whether it came back. */
export function HandoffSentCard({
  entry,
  className,
}: {
  entry: BotHandoffEntry & { title: string }
  className?: string
}) {
  const { t } = useTranslation('bots')
  const bot = useBotsStore((s) => s.byId[entry.botId])
  const name = bot?.name ?? entry.botName
  return (
    <div data-entry-id={entry.id} data-bot-handoff="" className={cn('ks-botcard', className)}>
      <button
        type="button"
        className="ks-botho"
        aria-label={t('handoff.openBotNamed', { name })}
        onClick={() => openBot(entry.botId)}
      >
        <BotAvatar
          avatar={bot?.avatar ?? fallbackAvatar(name)}
          name={name}
          botId={entry.botId}
          size={26}
        />
        <span className="ks-botho__main">
          <span className="ks-botho__title" title={entry.prompt}>
            {t('handoff.ticketTo')} <b>{name}</b>
            {t('handoff.ticketSep')}
            {entry.title}
          </span>
          <span className="ks-botho__meta">{t('handoff.ticketMeta')}</span>
        </span>
        {entry.status === 'completed' ? (
          <span className="ks-botst" data-tone="done">
            <Glyph icon={Tick02Icon} size={13} />
            {t('handoff.ticketBack')}
          </span>
        ) : entry.status === 'failed' ? (
          <span className="ks-botst" data-tone="fail">
            <Glyph icon={AlertCircleIcon} size={13} />
            {t('handoff.ticketFailed')}
          </span>
        ) : (
          <span className="ks-botst" data-tone="run">
            <TurnDots phase="working" className="text-(--thread-fox)" />
            {t('handoff.ticketWorking')}
          </span>
        )}
      </button>
    </div>
  )
}

/**
 * What came back from a job handed to a Bot: its answer, the files it saved for the job, how long
 * it took, and a line saying the sender sees nothing else of the Bot.
 */
export function HandoffResultCard({
  sessionId,
  handoff,
  className,
}: {
  /** The session the report is in, the one that handed the job out. */
  sessionId: string
  handoff: FromHandoff
  className?: string
}) {
  const { t } = useTranslation('bots')
  const bot = useBotsStore((s) => s.byId[handoff.botId])
  const sender = useBotsStore(
    (s) => Object.values(s.byId).find((item) => botChatOfSession(item, sessionId) !== null)?.name,
  )
  const home = useBotsStore((s) => s.homes?.[handoff.botId] ?? null)
  const revealWorkspace = useBotsStore((s) => s.revealWorkspace)
  const canReveal = !isWeb && home === null
  const name = bot?.name ?? handoff.name
  const failed = handoff.status === 'failed'
  const openHandoffFile = (file: FromHandoffFile) => {
    if (!canReveal) {
      openBot(handoff.botId)
      openBotSpaceFile(handoff.botId, file.path)
      return
    }
    revealWorkspace(handoff.botId, file.path)
      .then((done) => {
        if (!done.ok) toast(t('handoff.revealFailed'), undefined, { tone: 'warning' })
      })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }
  return (
    <div className={cn('ks-botcard ks-botback', className)} data-selectable="">
      <div className="ks-botback__head">
        <BotAvatar
          avatar={bot?.avatar ?? handoff.avatar ?? fallbackAvatar(name)}
          name={name}
          botId={handoff.botId}
          size={22}
        />
        <span className="min-w-0 truncate">
          <button type="button" className="ks-botback__name" onClick={() => openBot(handoff.botId)}>
            {name}
          </button>{' '}
          {failed ? t('handoff.backFailed') : t('handoff.back')}
          <span className="ks-botback__job">
            {t('handoff.ticketSep')}
            {handoff.title}
          </span>
        </span>
        {handoff.tookMs > 0 && (
          <span className="ks-botback__took">
            {t('handoff.took', { time: runningFor(handoff.tookMs) })}
          </span>
        )}
      </div>
      {handoff.result ? (
        <div className={cn('ks-botback__body', failed && 'ks-botback__body--failed')}>
          <Markdown markdown={handoff.result} />
        </div>
      ) : (
        <p className="ks-botback__body ks-botback__body--none">{t('handoff.noResult')}</p>
      )}
      {handoff.files && handoff.files.length > 0 && (
        <div className="ks-botback__files">
          {handoff.files.map((file) => (
            <button
              key={file.path}
              type="button"
              className="ks-botfile"
              title={canReveal ? t('handoff.revealFile', { name: file.name }) : file.name}
              onClick={() => openHandoffFile(file)}
            >
              <span className="ks-botfile__ic" aria-hidden>
                <Glyph icon={IMAGE.test(file.name) ? Image01Icon : File02Icon} size={13} />
              </span>
              <span className="truncate">{file.name}</span>
              <small>{bytes(file.bytes)}</small>
            </button>
          ))}
        </div>
      )}
      <div className="ks-botback__foot">
        <Glyph icon={SquareLock01Icon} size={11} />
        {sender
          ? t('handoff.privacy', { from: sender, name })
          : t('handoff.privacySession', { name })}
      </div>
    </div>
  )
}
