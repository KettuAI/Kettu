// A plugin Kettu recalled because it is malicious, as the Marketplace shows it: the notice on its
// page, the reason before one is installed, and the question before one is turned on again.

import type { ReactNode } from 'react'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { recallText, type PluginRecallNotice, type PluginRecallState } from '@shared/plugin-recalls'
import { Icon } from '@renderer/components/affect/app-shell'
import { calendarDate } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { ConfirmDialog } from './dialogs'
import './plugin-recall.css'

/** The notice of a recall on a plugin's page: why, what it could reach and what to do now. */
export function RecallNotice({
  recall,
  access,
  advice,
  leftover,
  children,
}: {
  recall: PluginRecallState
  /** What it had access to, in plain words. */
  access: string
  /** What the user can do about it. */
  advice: string
  /** Whether it could run programs, of which Kettu may not have found each. */
  leftover: boolean
  /** The ways on: Uninstall first. */
  children: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const off = recall.stopFailed ? 'recall.stopFailed' : 'recall.stopped'
  return (
    <section
      className="k-recall"
      data-tone={recall.stopped ? 'danger' : undefined}
      aria-label={t('recall.mark')}
    >
      <header className="k-recall__head">
        <Icon icon={Alert02Icon} size={16} />
        <span>
          <b>{t(recall.stopped ? 'recall.title' : 'recall.titleOn')}</b>
          <small>{t(recall.stopped ? off : 'recall.running')}</small>
        </span>
        <time dateTime={new Date(recall.recalledAt).toISOString()}>
          {calendarDate(recall.recalledAt)}
        </time>
      </header>
      <dl className="k-recall__facts" data-selectable="">
        <dt>{t('recall.why')}</dt>
        <dd>{recallText(recall.reason, currentLocale())}</dd>
        <dt>{t('recall.access')}</dt>
        <dd>{access}</dd>
        <dt>{t('recall.toDo')}</dt>
        <dd>
          {advice}
          {leftover && <p>{t('recall.leftover')}</p>}
        </dd>
      </dl>
      <div className="k-recall__acts">{children}</div>
    </section>
  )
}

/** Why a recalled package should not be installed, at the top of the card that installs it. */
export function RecallWarning({ recall }: { recall: PluginRecallNotice }) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="mx-errbox" role="alert">
      <span className="mx-errbox__ic" aria-hidden="true">
        <Icon icon={Alert02Icon} size={16} />
      </span>
      <div className="mx-errbox__body">
        <b>{t('recall.title')}</b>
        <p data-selectable="">{recallText(recall.reason, currentLocale())}</p>
        <p>{t('recall.installNote')}</p>
      </div>
    </div>
  )
}

/** The question before a recalled plugin runs again; `action` turns it on. */
export function TurnOnRecalledDialog({
  name,
  recall,
  open,
  onOpenChange,
  action,
}: {
  name: string
  recall: PluginRecallNotice
  open: boolean
  onOpenChange: (open: boolean) => void
  action: () => Promise<unknown>
}) {
  const { t } = useTranslation('marketplace')
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('recall.confirmTitle', { name })}
      body={recallText(recall.reason, currentLocale())}
      sub={t('recall.confirmNote')}
      confirm={t('recall.turnOn')}
      action={async () => {
        await action()
      }}
    />
  )
}
