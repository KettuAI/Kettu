import { useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { listOf, type ReplyCard } from '@shared/reply-cards'
import { copyOrTell } from '@renderer/lib/clipboard'
import { useCard } from './card-context'
import { draftChangeText, draftSubmitText } from './draft-names'
import { px } from './measure'
import { CardButton, CardFooter, CardText, WaitRows } from './parts'
import { draftBody } from './readers'

/** Words that go out in the user's name. A press on them edits; what goes on is the edited text. */
export function Draft({
  card,
  draftName = null,
  plain = false,
}: {
  card: ReplyCard
  draftName?: string | null
  plain?: boolean
}) {
  const { t } = useTranslation('session')
  const { sessionId, memory, remember, send, width, measure } = useCard()
  const [editing, setEditing] = useState(false)
  const [copied, setCopied] = useState(false)
  const written = draftBody(card)
  const body = memory.body ?? written
  const { to, cc, subject, kind = '' } = card.set
  const mono = /^(?:commit|提交)/i.test(kind)
  const edited = body.trim() !== written
  const editable = !plain && card.done && sessionId !== null
  const isEditing = !plain && editing

  const submit = () => {
    send(
      draftSubmitText(card, body, edited, draftName, t),
      to ? t('cards.draft.sent') : t('cards.draft.used'),
    )
  }
  const change = (how: string) => send(draftChangeText(how, body, edited, draftName, t), how)
  const headLabels = [
    to ? t('cards.draft.to') : '',
    cc ? t('cards.draft.cc') : '',
    subject ? t('cards.draft.subject') : '',
  ].filter(Boolean)
  const headWidth = Math.min(
    Math.max(60, Math.floor(width * 0.28)),
    Math.ceil(Math.max(44, ...headLabels.map((label) => measure(label, 12.5)))) + 16,
  )
  return (
    <>
      {(to || cc || subject) && (
        <dl className="rc-draft-head" style={{ '--rc-name': px(headWidth) } as CSSProperties}>
          {to && <Names label={t('cards.draft.to')} names={to} />}
          {cc && <Names label={t('cards.draft.cc')} names={cc} />}
          {subject && (
            <div>
              <dt>{t('cards.draft.subject')}</dt>
              <dd>
                <b>{subject}</b>
              </dd>
            </div>
          )}
        </dl>
      )}
      {isEditing ? (
        <textarea
          className="rc-draft-body"
          data-mono={mono || undefined}
          aria-label={t('cards.draft.body')}
          // Opened by a press on the text, so the caret belongs in it.
          autoFocus
          value={body}
          onChange={(event) => remember({ body: event.target.value })}
          onBlur={() => setEditing(false)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) setEditing(false)
          }}
        />
      ) : body !== '' ? (
        <div
          className="rc-draft-body"
          data-mono={mono || undefined}
          data-selectable=""
          data-editable={editable || undefined}
          {...(editable && {
            role: 'button',
            tabIndex: 0,
            'aria-label': t('cards.draft.edit'),
            onClick: (event) => {
              // Selecting words to copy them is no press.
              if (!getSelection()?.isCollapsed) return
              if ((event.target as Element).closest('a, button')) return
              setEditing(true)
            },
            onKeyDown: (event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              setEditing(true)
            },
          })}
        >
          {body.split('\n').map((line, i) =>
            line.trim() === '' ? (
              <p key={i} />
            ) : (
              <p key={i}>
                <CardText>{line}</CardText>
              </p>
            ),
          )}
        </div>
      ) : null}
      {!card.done && body === '' && <WaitRows count={3} height={24} />}
      {!plain && card.done && (
        <CardFooter
          hint={
            sessionId !== null && (
              <span className="rc-tones">
                {listOf(card.set.tone ?? t('cards.draft.tones')).map((how) => (
                  <button key={how} type="button" onClick={() => change(how)}>
                    {how}
                  </button>
                ))}
              </span>
            )
          }
        >
          <CardButton
            quiet
            onClick={() =>
              void copyOrTell(body, () => {
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              })
            }
          >
            {copied ? t('cards.copied') : t('cards.copy')}
          </CardButton>
          {sessionId !== null && (
            <CardButton onClick={submit}>
              {card.set.submit ?? (to ? t('cards.draft.send') : t('cards.draft.use'))}
            </CardButton>
          )}
        </CardFooter>
      )}
    </>
  )
}

function Names({ label, names }: { label: string; names: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {listOf(names).map((name) => (
          <span key={name}>{name}</span>
        ))}
      </dd>
    </div>
  )
}
