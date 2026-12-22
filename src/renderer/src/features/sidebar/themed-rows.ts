// What a row's template is given that several kinds of rows share.

import type { TFunction } from 'i18next'
import type { KnownExpiry } from '@shared/prompt-cache'
import { backgroundText, hasNamedBackground, type RowStatus } from './row-status'

const SILENT = { status: '', statusLabel: '', waiting: 0 }

/** What `SessionIndicator` marks, in its order, as fields. */
export function statusFields(
  t: TFunction<'sidebar'>,
  status: RowStatus | null,
  expiring: KnownExpiry | null = null,
  label?: string,
): { status: string; statusLabel: string; waiting: number } {
  if (!status) return SILENT
  const { waiting, background } = status
  const say = (kind: string, text: string) => ({
    status: kind,
    statusLabel: label ?? text,
    waiting,
  })
  if (waiting > 0) return say('waiting', t('indicator.waiting', { count: waiting }))
  if (status.failed) return say('failed', t('indicator.error'))
  if (status.running) return say('running', t('indicator.running'))
  if (status.interrupted) return say('interrupted', t('indicator.interrupted'))
  if (background) {
    return say(
      'background',
      hasNamedBackground(background)
        ? t('indicator.background', { work: backgroundText(t, background) })
        : t('indicator.backgroundUnnamed'),
    )
  }
  if (status.starting) return say('starting', t('indicator.starting'))
  if (expiring) return { ...SILENT, status: 'expiring' }
  return status.unread ? say('unread', t('indicator.unread')) : SILENT
}
