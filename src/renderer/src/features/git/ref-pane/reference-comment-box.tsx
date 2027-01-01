import { useCallback, useState, type FocusEvent, type KeyboardEvent } from 'react'
import { LockIcon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { MAX_REFERENCE_COMMENT_CHARS } from '@shared/git-thread'
import { Glyph } from '@renderer/features/shell/glyph'
import { formatShortcut, isMod } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import {
  EMPTY_DRAFT,
  loadThread,
  postComment,
  setDraft,
  threadKeyOf,
  useReferenceThreadsStore,
} from '@renderer/stores/reference-threads'
import { GitButton } from '../parts/button'

/**
 * The box a comment on the issue or pull request is written in. Its words live in the store, so
 * they outlast the tab being hidden, and it sends one comment at a time. Empty and not in use, it
 * is one line; written in, or holding words not sent, it opens with its button.
 */
export function ReferenceCommentBox({
  hostId,
  url,
  locked,
}: {
  hostId: string | null
  url: string
  locked: boolean
}) {
  const { t } = useTranslation('git')
  const key = threadKeyOf(hostId, url)
  const draft = useReferenceThreadsStore((s) => s.drafts[key] ?? EMPTY_DRAFT)
  const checking = useReferenceThreadsStore((s) => !!s.threads[key]?.loading)
  const over = draft.body.length - MAX_REFERENCE_COMMENT_CHARS
  const blank = draft.body.trim() === ''
  const send = useCallback(() => void postComment(hostId, url), [hostId, url])
  const [inUse, setInUse] = useState(false)
  const open = inUse || draft.body.length > 0 || draft.posting || !!draft.error || draft.unconfirmed
  // Focus moving within the box, as to its button, keeps it open.
  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setInUse(false)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || !isMod(event)) return
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    if (!blank && over <= 0 && !draft.unconfirmed) send()
  }

  return (
    <div
      className={cn('shrink-0 border-t border-(--git-line) px-3.5', open ? 'pt-2.5 pb-3' : 'py-2')}
      data-open={open || undefined}
      onFocus={() => setInUse(true)}
      onBlur={onBlur}
    >
      {locked && (
        <p className="mb-2 flex items-center gap-1.5 text-xs text-tertiary">
          <Glyph icon={LockIcon} size={12} className="shrink-0" />
          {t('thread.composer.locked')}
        </p>
      )}
      <textarea
        value={draft.body}
        rows={open ? 3 : 1}
        readOnly={draft.posting}
        aria-busy={draft.posting || undefined}
        aria-label={t('thread.composer.label')}
        placeholder={t('thread.composer.placeholder')}
        onChange={(event) => setDraft(hostId, url, event.target.value)}
        onKeyDown={onKeyDown}
        className={cn(
          'kg-pr-input block w-full resize-none px-2.5 text-small leading-[1.5] outline-none focus-visible:ring-0',
          open ? 'max-h-40 min-h-16 py-2' : 'h-8 overflow-hidden py-1.5 whitespace-nowrap',
          'placeholder:text-placeholder',
          draft.posting && 'opacity-70',
        )}
      />
      {draft.error && (
        <p role="alert" className="mt-1.5 text-small break-words text-danger">
          {draft.error}
        </p>
      )}
      {draft.unconfirmed && (
        <div className="mt-1.5 flex items-center gap-2">
          <p className="min-w-0 flex-1 text-small text-secondary">
            {t('thread.composer.unconfirmed')}
          </p>
          <GitButton
            inRow
            icon={RefreshIcon}
            busy={checking}
            label={t('thread.composer.check')}
            onClick={() => void loadThread(hostId, url, true)}
          />
        </div>
      )}
      {open && (
        <div className="mt-2 flex items-center gap-2">
          <span
            className={cn('min-w-0 flex-1 truncate text-xs tabular-nums', {
              'text-danger': over > 0,
              'text-tertiary': over <= 0,
            })}
          >
            {over > 0
              ? t('thread.composer.tooLong', { count: over })
              : t('thread.composer.hint', { shortcut: formatShortcut('Mod+Enter') })}
          </span>
          <GitButton
            primary
            inRow
            busy={draft.posting}
            disabled={blank || over > 0 || draft.unconfirmed}
            label={draft.posting ? t('thread.composer.posting') : t('thread.composer.post')}
            onClick={send}
          />
        </div>
      )}
    </div>
  )
}
