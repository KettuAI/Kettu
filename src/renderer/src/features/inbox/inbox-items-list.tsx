// Multi-item decision list inside an Inbox message (`item.items`).
// Each sub-item can pick one choice or write a short custom note; already answered items stay
// visible as read-only and cannot be re-submitted.

import { useCallback, useEffect, useRef, useState } from 'react'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentInboxSubItem } from '@shared/agent-inbox'
import { createImeCompositionGuard, shouldSubmitOnEnterKeyDown } from '@shared/ime-guard'
import { Icon } from '@renderer/components/affect/app-shell'
import { SafeMarkdown } from '@renderer/features/session/markdown/safe-markdown'
import type { InboxSubItemPick } from './inbox-store'

export function InboxSubItemsList({
  messageKey,
  items,
  sessionId,
  picks,
  disabled,
  onPick,
}: {
  messageKey: string
  items: readonly AgentInboxSubItem[]
  sessionId: string | null
  picks: Readonly<Record<string, InboxSubItemPick>>
  disabled: boolean
  onPick: (subItemId: string, pick: InboxSubItemPick | null) => void
}) {
  const { t } = useTranslation('overview')
  const [ime] = useState(createImeCompositionGuard)
  const [editing, setEditing] = useState<{
    messageKey: string
    subId: string
    draft: string
  } | null>(null)
  const ownInputRef = useRef<HTMLInputElement>(null)

  const activeEditing = editing && editing.messageKey === messageKey ? editing : null
  const editingSubId = activeEditing?.subId ?? null
  const ownDraft = activeEditing?.draft ?? ''

  useEffect(() => {
    if (editingSubId) {
      ownInputRef.current?.focus()
    }
  }, [editingSubId])

  const commitOwn = useCallback(
    (subId: string, raw: string) => {
      const trimmed = raw.trim()
      if (trimmed) {
        onPick(subId, { text: trimmed, label: trimmed })
      }
      setEditing(null)
    },
    [onPick],
  )

  const cancelOwn = useCallback(() => {
    ime.reset()
    setEditing(null)
  }, [ime])

  return (
    <ol className="k-ib-items" data-kettu-region="inbox-items">
      {items.map((sub, index) => {
        const answered = sub.answered
        const pick = answered ? undefined : picks[sub.id]
        const isDone = Boolean(answered || pick)
        const isEditing = !answered && editingSubId === sub.id
        const isCustomPick = Boolean(pick && pick.choiceId === undefined && pick.text)

        return (
          <li
            key={sub.id}
            className="k-ib-item"
            data-ok={isDone ? '' : undefined}
            data-locked={answered ? '' : undefined}
            data-sub-item={sub.id}
          >
            <span className="k-ib-items__n" aria-hidden="true">
              {isDone ? <Icon icon={Tick02Icon} size={13} stroke={2.6} /> : index + 1}
            </span>
            <div className="k-ib-item__body">
              <h3 className="k-ib-item__title" dir="auto">
                <span>{sub.title}</span>
                {sub.tag && <em className="k-ib-item__tag">{sub.tag}</em>}
              </h3>

              {sub.context && (
                <SafeMarkdown
                  markdown={sub.context}
                  sessionId={sessionId}
                  className="k-ib-md"
                  linkClassName="k-ib-md__link"
                  hardBreaks
                  rawHtml={false}
                  dir="auto"
                  selectable
                />
              )}

              {answered ? (
                <div className="k-ib-picks k-ib-picks--locked" aria-label={sub.title}>
                  <span className="k-ib-pick k-ib-pick--locked" aria-disabled="true">
                    <span dir="auto">{answered.label}</span>
                    <small>{t('inbox.items.answered')}</small>
                  </span>
                </div>
              ) : (
                <div className="k-ib-picks" role="radiogroup" aria-label={sub.title}>
                  {sub.choices.map((choice) => {
                    const checked = pick?.choiceId === choice.id
                    return (
                      <button
                        key={choice.id}
                        type="button"
                        role="radio"
                        className="k-ib-pick"
                        disabled={disabled}
                        aria-checked={checked}
                        onClick={() => {
                          if (editingSubId === sub.id) cancelOwn()
                          onPick(
                            sub.id,
                            checked ? null : { choiceId: choice.id, label: choice.title },
                          )
                        }}
                      >
                        <span dir="auto">{choice.title}</span>
                        {choice.recommended && <small>{t('inbox.items.recommended')}</small>}
                      </button>
                    )
                  })}

                  {isEditing ? (
                    <input
                      ref={ownInputRef}
                      type="text"
                      className="k-ib-picks__own"
                      value={ownDraft}
                      disabled={disabled}
                      aria-label={t('inbox.items.writeOwn')}
                      placeholder={t('inbox.items.writeOwnPlaceholder')}
                      dir="auto"
                      onChange={(e) =>
                        setEditing({ messageKey, subId: sub.id, draft: e.target.value })
                      }
                      onCompositionStart={() => ime.onCompositionStart()}
                      onCompositionEnd={() => ime.onCompositionEnd()}
                      onBlur={() => {
                        ime.reset()
                        commitOwn(sub.id, ownDraft)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          e.stopPropagation()
                          cancelOwn()
                          return
                        }
                        if (shouldSubmitOnEnterKeyDown(e, { imeGuard: ime })) {
                          e.preventDefault()
                          commitOwn(sub.id, ownDraft)
                        }
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      role="radio"
                      className="k-ib-pick"
                      disabled={disabled}
                      aria-checked={isCustomPick}
                      onClick={() => {
                        setEditing({
                          messageKey,
                          subId: sub.id,
                          draft: isCustomPick ? (pick?.text ?? '') : '',
                        })
                      }}
                    >
                      <span dir="auto">
                        {isCustomPick ? pick!.label : t('inbox.items.writeOwn')}
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </li>
        )
      })}
    </ol>
  )
}
