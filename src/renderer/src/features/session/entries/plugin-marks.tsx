// What a thread shows of plugins that write to a session: the card of a message one sent, and the
// note under a message of the user's that one changed, with the difference and the way back.

import { useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowTurnBackwardIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { splitPrompt } from '@shared/prompt-blocks'
import type { PluginRewritten } from '@shared/thread-plugins'
import type { UserContent } from '@shared/thread'
import { toast } from '@renderer/components/ui/toast'
import { openPluginPage } from '@renderer/features/marketplace/plugin-landing'
import { PluginTile } from '@renderer/features/plugin-views/plugin-tile'
import { errorMessage, host } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { wordDiff } from '@renderer/viewers/document/word-diff'

/** Opens a plugin's page on the session's host, at `row` when there is one; Back returns here. */
function openPluginOf(sessionId: string, pluginId: string, row?: string): void {
  const session = useSessionsStore.getState().byId[sessionId]
  openPluginPage(pluginId, {
    ...(row === undefined ? {} : { row }),
    ...(session
      ? {
          hostId: hostOfSession(session),
          from: { kind: 'session', sessionId, projectPath: session.projectPath },
        }
      : {}),
  })
}

const NAME =
  'min-w-0 truncate rounded-sm outline-none hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:underline'

/** A plugin's name as the thread writes it, which leads to its page. */
export function PluginNameLink({
  sessionId,
  pluginId,
  row,
  className = NAME,
  children,
}: {
  sessionId: string
  pluginId: string
  row?: string
  className?: string
  children?: ReactNode
}) {
  return (
    <button
      type="button"
      dir="auto"
      className={className}
      onClick={() => openPluginOf(sessionId, pluginId, row)}
    >
      {children}
    </button>
  )
}

/** A message a plugin sent: the quoted card of another sender, headed by the plugin. */
export function FromPluginCard({
  pluginId,
  title,
  sessionId,
  children,
}: {
  pluginId: string
  title: string
  sessionId: string
  children: ReactNode
}) {
  const { useMarketplaceStore } = useHostScope()
  const contents = useMarketplaceStore(
    (s) => s.plugins?.find((plugin) => plugin.id === pluginId)?.contents,
  )
  return (
    <figure className="ks-from">
      <figcaption className="ks-from__head">
        <PluginTile name={contents?.name ?? title} icon={contents?.icon ?? null} size={14} />
        <PluginNameLink sessionId={sessionId} pluginId={pluginId}>
          {title}
        </PluginNameLink>
        <HugeiconsIcon
          icon={ArrowTurnBackwardIcon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3 shrink-0"
        />
      </figcaption>
      {children}
    </figure>
  )
}

const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}'
const PIECES = new RegExp(`\\s+|[${CJK}]|[^\\s${CJK}]+`, 'gu')

/** A text's words and the spaces between them; scripts written without spaces, by character. */
const pieces = (text: string): string[] => text.match(PIECES) ?? []

/**
 * Under a message plugins changed before it was sent: which ones, the user's own text with what
 * was taken out and put in, and one press that sends it again as the user wrote it.
 */
export function RewrittenNote({
  sessionId,
  entryId,
  rewritten,
  content,
}: {
  sessionId: string
  entryId: string
  rewritten: PluginRewritten
  content: readonly UserContent[]
}) {
  const { t } = useTranslation('session')
  const [open, setOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const names = new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(
    rewritten.by.map(({ plugin }) => plugin),
  )
  const restore = async (): Promise<void> => {
    setSending(true)
    try {
      await host('sessions.sendOriginal', { sessionId, entryId })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setSending(false)
    }
  }
  return (
    <>
      <span className="ks-user__note flex items-center gap-1">
        <button
          type="button"
          dir="auto"
          className="min-w-0 truncate rounded-sm underline-offset-2 outline-none hover:underline focus-visible:focus-ring"
          onClick={() => openPluginOf(sessionId, rewritten.by.at(-1)!.pluginId)}
        >
          {t('userEntry.changed', { plugins: names })}
        </button>
        <span aria-hidden>·</span>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((shown) => !shown)}
          className="shrink-0 rounded-sm underline-offset-2 outline-none hover:underline focus-visible:focus-ring"
        >
          {open ? t('userEntry.hideChanges') : t('userEntry.showChanges')}
        </button>
        <span aria-hidden>·</span>
        <button
          type="button"
          disabled={sending}
          onClick={() => void restore()}
          className="shrink-0 rounded-sm underline-offset-2 outline-none hover:underline focus-visible:focus-ring disabled:opacity-50"
        >
          {t('userEntry.sendOriginal')}
        </button>
      </span>
      {open && <Changes original={rewritten.original} content={content} />}
    </>
  )
}

function Changes({ original, content }: { original: string; content: readonly UserContent[] }) {
  const { t } = useTranslation('session')
  const parts = useMemo(() => {
    const text = content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n\n')
    const sent = splitPrompt(text)
    return wordDiff(original, `${sent.command}${sent.text}`, pieces)
  }, [original, content])
  return (
    <div className="ks-user__sent" data-selectable="" aria-label={t('userEntry.changesLabel')}>
      {parts.map((part, i) =>
        part.op === 'removed' ? (
          <del key={i} className="rounded-xs bg-(--diff-del-word)">
            {part.text}
          </del>
        ) : part.op === 'added' ? (
          <ins key={i} className="rounded-xs bg-(--diff-add-word) text-foreground no-underline">
            {part.text}
          </ins>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </div>
  )
}
