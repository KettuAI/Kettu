import { useState, type ReactNode } from 'react'
import {
  AlertCircleIcon,
  ArrowLeft01Icon,
  Loading03Icon,
  PencilEdit02Icon,
  SquareLock02Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { cn } from '@renderer/lib/utils'
import { glideReviewRows } from './ask-card-hooks'

export function AskHeader({
  mark,
  who,
  count,
  all,
  answered,
  step = 0,
  review = false,
  segments,
  onGo,
  disabled,
  trailing,
}: {
  mark?: ReactNode
  who: ReactNode
  count: number
  all: boolean
  answered: number
  step?: number
  review?: boolean
  segments?: readonly { title: string; given: boolean }[]
  onGo?: (index: number) => void
  disabled?: boolean
  trailing?: ReactNode
}) {
  const { t } = useTranslation('session')
  return (
    <header className="ks-ask__head">
      {mark && (
        <span className="ks-ask__mark" aria-hidden="true">
          {mark}
        </span>
      )}
      <span className="ks-ask__who">{who}</span>
      <span className="ks-ask__spacer" />
      {count > 1 &&
        (all ? (
          <span className="ks-ask__count">
            {t('question.answeredHeader', { answered, total: count })}
          </span>
        ) : (
          <>
            {segments && (
              <nav className="ks-ask__seg" aria-label={t('question.steps')}>
                {segments.map((seg, i) => (
                  <button
                    key={i}
                    type="button"
                    title={seg.title}
                    aria-label={t('question.stepLabel', { number: i + 1, question: seg.title })}
                    data-given={seg.given ? '' : undefined}
                    aria-current={!review && i === step ? 'step' : undefined}
                    disabled={disabled}
                    onClick={() => onGo?.(i)}
                  />
                ))}
              </nav>
            )}
            <span className="ks-ask__count">
              {review ? `${answered} / ${count}` : `${step + 1} / ${count}`}
            </span>
          </>
        ))}
      {trailing}
    </header>
  )
}

export function AskEndMark({ keyNumber }: { keyNumber?: number }) {
  return (
    <span className="ks-ask__end" aria-hidden="true">
      {keyNumber !== undefined && keyNumber <= 9 && <kbd>{keyNumber}</kbd>}
      <HugeiconsIcon icon={Tick02Icon} size={13} strokeWidth={2.8} aria-hidden />
    </span>
  )
}

export function AskOptionRow({
  label,
  tag,
  description,
  many,
  checked,
  keyNumber,
  disabled,
  onClick,
}: {
  label: ReactNode
  tag?: string
  description?: ReactNode
  many: boolean
  checked: boolean
  keyNumber?: number
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="ks-ask__row"
      role={many ? 'checkbox' : 'radio'}
      aria-checked={checked}
      disabled={disabled}
      data-answer-option={keyNumber !== undefined && keyNumber <= 9 ? keyNumber : undefined}
      onClick={onClick}
    >
      <span className="ks-ask__text">
        <span className="ks-ask__label" dir="auto">
          {label}
          {tag && <em className="ks-ask__tag"> {tag}</em>}
        </span>
        {description && (
          <span className="ks-ask__desc" dir="auto">
            {description}
          </span>
        )}
      </span>
      <AskEndMark keyNumber={keyNumber} />
    </button>
  )
}

export function AskOwnRow({
  value,
  placeholder,
  ariaLabel,
  secret = false,
  only = false,
  keyNumber,
  disabled,
  onChange,
  onTypingChange,
}: {
  value: string
  placeholder: string
  ariaLabel: string
  secret?: boolean
  only?: boolean
  keyNumber?: number
  disabled?: boolean
  onChange: (value: string) => void
  onTypingChange?: (typing: boolean) => void
}) {
  const [focused, setFocused] = useState(false)
  const hasText = value.trim() !== ''
  const fieldProps = {
    'data-ask-own': '',
    autoComplete: 'off',
    value,
    placeholder,
    disabled,
    'aria-label': ariaLabel,
    onFocus: () => {
      setFocused(true)
      if (!secret) onTypingChange?.(true)
    },
    onBlur: () => {
      setFocused(false)
      if (!secret) onTypingChange?.(false)
    },
    onChange: (e: { target: { value: string } }) => onChange(e.target.value),
  }
  return (
    <label
      className={cn('ks-ask__row ks-ask__own', only && 'ks-ask__own--only')}
      data-picked={hasText && !only ? '' : undefined}
      data-active={focused || hasText ? '' : undefined}
      data-answer-option={
        !only && keyNumber !== undefined && keyNumber <= 9 ? keyNumber : undefined
      }
    >
      <span className="ks-ask__own-icon" aria-hidden="true">
        <HugeiconsIcon
          icon={secret ? SquareLock02Icon : PencilEdit02Icon}
          size={16}
          strokeWidth={1.8}
          aria-hidden
        />
      </span>
      {secret ? <input type="password" {...fieldProps} /> : <textarea rows={1} {...fieldProps} />}
      {!only && <AskEndMark keyNumber={keyNumber} />}
    </label>
  )
}

export function AskKeyHint({ keys, label }: { keys: readonly string[]; label: string }) {
  return (
    <span className="ks-ask__kb">
      {keys.map((key, i) =>
        key === '–' ? (
          <span key={i} aria-hidden="true">
            –
          </span>
        ) : (
          <kbd key={i}>{key}</kbd>
        ),
      )}
      <span className="ks-ask__kb-text">{label}</span>
    </span>
  )
}

export function AskKeysHint({ maxKey, showNavigate }: { maxKey: number; showNavigate: boolean }) {
  const { t } = useTranslation('session')
  const clamped = Math.min(9, maxKey)
  if (clamped < 1) return null
  return (
    <>
      <AskKeyHint
        keys={clamped === 1 ? ['1'] : ['1', '–', String(clamped)]}
        label={t('question.keyChoose')}
      />
      {showNavigate && <AskKeyHint keys={['←', '→']} label={t('question.keyNavigate')} />}
    </>
  )
}

export function AskNewLineHint() {
  const { t } = useTranslation('session')
  return <AskKeyHint keys={['⇧', '↵']} label={t('question.keyNewLine')} />
}

export function AskErrorBanner({ error }: { error: string | null }) {
  const { t } = useTranslation('session')
  if (!error) return null
  const clean = error.trim().replace(/[.。]+$/, '')
  return (
    <div className="ks-ask__err" role="alert">
      <HugeiconsIcon icon={AlertCircleIcon} size={15} strokeWidth={2} aria-hidden />
      <span>
        <b>{t('question.sendFailed')}</b>
        {t('question.sendFailedDetail', { error: clean })}
      </span>
    </div>
  )
}

export function AskFooter({
  back,
  hint,
  ghost,
  primary,
}: {
  back?: { label: string; onClick: () => void; disabled?: boolean }
  hint?: ReactNode
  ghost?: { label: string; onClick: () => void; disabled?: boolean }
  primary?: {
    label: string
    onClick: () => void
    disabled?: boolean
    busy?: boolean
    answerEnter?: boolean
  }
}) {
  return (
    <footer className="ks-ask__foot">
      {back && (
        <button
          type="button"
          className="ks-ask__ghost ks-ask__back"
          disabled={back.disabled}
          onClick={back.onClick}
        >
          <HugeiconsIcon icon={ArrowLeft01Icon} size={15} strokeWidth={2} aria-hidden />
          {back.label}
        </button>
      )}
      <span className="ks-ask__hint" aria-live="polite">
        {typeof hint === 'string' ? (
          hint ? (
            <span className="ks-ask__hint-text">{hint}</span>
          ) : null
        ) : (
          hint
        )}
      </span>
      <span className="ks-ask__spacer" />
      {ghost && (
        <button
          type="button"
          className="ks-ask__ghost"
          disabled={ghost.disabled}
          onClick={ghost.onClick}
        >
          {ghost.label}
        </button>
      )}
      {primary && (
        <button
          type="button"
          className="ks-ask__primary"
          disabled={primary.disabled}
          data-answer-enter={primary.answerEnter ? '' : undefined}
          onClick={primary.onClick}
        >
          {primary.label}
          {primary.busy ? (
            <HugeiconsIcon
              icon={Loading03Icon}
              size={14}
              strokeWidth={2.2}
              className="ks-ask__spin"
              aria-hidden
            />
          ) : (
            <span className="ks-ask__enter" aria-hidden="true">
              ↵
            </span>
          )}
        </button>
      )}
    </footer>
  )
}

export function AskReviewList({
  items,
  disabled,
  onEdit,
}: {
  items: readonly {
    question: ReactNode
    answer: ReactNode | null
    secret?: boolean
  }[]
  disabled?: boolean
  onEdit: (index: number) => void
}) {
  const { t } = useTranslation('session')
  return (
    <div className="ks-ask__review">
      <h3 className="ks-ask__title">{t('question.reviewHeading')}</h3>
      <div
        ref={glideReviewRows}
        className="ks-ask__rows"
        role="group"
        aria-label={t('question.reviewStep')}
      >
        {items.map((item, i) => (
          <button
            key={i}
            type="button"
            data-review-row={i}
            className="ks-ask__row"
            disabled={disabled}
            onClick={() => onEdit(i)}
          >
            <span className="ks-ask__text">
              <span className="ks-ask__desc" dir="auto">
                {item.question}
              </span>
              {item.secret ? (
                <span className="ks-ask__label ks-ask__label--quiet">
                  <HugeiconsIcon icon={SquareLock02Icon} size={13} strokeWidth={1.9} aria-hidden />
                  {t('question.secret')}
                </span>
              ) : item.answer !== null ? (
                <span className="ks-ask__label" dir="auto">
                  {item.answer}
                </span>
              ) : (
                <span className="ks-ask__label ks-ask__label--quiet">{t('question.skipped')}</span>
              )}
            </span>
            <span className="ks-ask__edit">{t('question.edit')}</span>
          </button>
        ))}
      </div>
    </div>
  )
}
