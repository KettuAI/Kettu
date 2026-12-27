import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ThreadEntry } from '@shared/thread'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { press } from '@renderer/features/theme-components/press'
import { Themed } from '@renderer/features/theme-components/themed'
import { useNow } from '@renderer/lib/use-now'
import { useEditable, useEditFrom } from './edit-from-here'
import { QuickReplyNote } from './quick-reply-note'
import { turnEndTagText } from './turn-end'
import { useCopied } from './use-copied'
import { userText } from './user-text'

type UserEntry = Extract<ThreadEntry, { kind: 'user' }>

/** A message you sent as the theme draws it, with what Kettu's own row under it can do. */
export function ThemedUser({
  of,
  sessionId,
  entry,
  end,
  card,
  message,
  attachments,
  notes,
  channel,
  actions,
  animation,
  fallback,
}: {
  of: ActiveComponent<'thread.user'>
  sessionId: string
  entry: UserEntry
  end: Parameters<typeof turnEndTagText> | null
  /** Whether the words come in a card of Kettu's that names their sender. */
  card: boolean
  message: ReactNode
  attachments: ReactNode
  notes: ReactNode
  channel: ReactNode
  actions: ReactNode
  animation: string | undefined
  fallback: ReactNode
}) {
  const { t } = useTranslation(['session', 'common'])
  const canEdit = useEditable(sessionId, entry.id)
  const edit = useEditFrom(sessionId, entry.id)
  const [copied, copy] = useCopied()
  // Keeps a template's "5 min ago" right.
  useNow()
  const ended = end && turnEndTagText(...end)
  return (
    <>
      <Themed
        of={of}
        data={{
          words: !!message,
          card,
          ...(entry.device ? { device: t('userEntry.device', { device: entry.device.name }) } : {}),
          ...(entry.steered ? { steered: t('userActions.steered') } : {}),
          ...(entry.at === undefined ? {} : { at: entry.at }),
          ...(ended ? { ended } : {}),
          canEdit,
          copied,
        }}
        actions={{
          copy: press({
            label: t(copied ? 'common:actions.copied' : 'userActions.copyMessage'),
            onPress: () => copy(userText(entry.content)),
          }),
          edit: canEdit
            ? press({
                label: t('userActions.edit'),
                tip: t('userActions.edit'),
                onPress: (event) => edit.start(event.currentTarget),
              })
            : null,
        }}
        parts={{
          // Find in session looks for its words here.
          message: message && (
            <div data-search-body="" className="min-w-0">
              {message}
            </div>
          ),
          attachments,
          notes,
          channel,
          actions,
        }}
        root={{ 'data-kettu-slot': 'message-user', className: animation }}
        fallback={fallback}
      />
      {entry.quickReply && (
        <QuickReplyNote sessionId={sessionId} entryId={entry.id} quickReply={entry.quickReply} />
      )}
      {edit.popover}
    </>
  )
}
