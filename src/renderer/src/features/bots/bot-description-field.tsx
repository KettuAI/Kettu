import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { BOT_DESCRIPTION_CHARS } from '@shared/bots'
import { SetInput } from '@renderer/features/settings/controls'

/** The one line that says what a Bot is for, apart from its role. */
export function BotDescriptionField({
  value,
  note,
  onChange,
  onDone,
}: {
  value: string
  note: ReactNode
  onChange: (value: string) => void
  /** Leaving the field, or Enter in it. */
  onDone?: () => void
}) {
  const { t } = useTranslation('bots')
  return (
    <section aria-label={t('manage.description')} className="k-group">
      <header className="ui-sg-head ui-ss-head">
        <span>
          <h2>{t('manage.description')}</h2>
          <p>{note}</p>
        </span>
      </header>
      <SetInput
        className="k-input--full kbn-description"
        value={value}
        maxLength={BOT_DESCRIPTION_CHARS}
        autoComplete="off"
        placeholder={t('manage.descriptionPlaceholder')}
        aria-label={t('manage.description')}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onDone}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return
          e.preventDefault()
          e.currentTarget.blur()
        }}
      />
    </section>
  )
}
