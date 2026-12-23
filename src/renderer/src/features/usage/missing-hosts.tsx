// What the page says of computers whose usage it could not read: a line over figures that lack
// theirs, or a notice in place of the figures when none of an account's computers answered.

import { useMemo } from 'react'
import { Alert02Icon, InformationCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import { Notice } from '@renderer/features/routines/kit'
import { loadUsagePage, useUsageStore, type UsagePage as PageData } from '@renderer/stores/usage'
import { useHostName } from '@renderer/stores/window-host'

export function MissingHosts({ page }: { page: PageData }) {
  const { t, i18n } = useTranslation('usage')
  const hostName = useHostName()
  const loading = useUsageStore((s) => s.loading)
  const names = useMemo(
    () =>
      new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(
        page.missing.map(hostName),
      ),
    [i18n.language, page.missing, hostName],
  )
  if (page.missing.length === 0) return null
  const retry = (
    <Button
      size={page.unread ? 'md' : 'sm'}
      variant="secondary"
      disabled={loading}
      onClick={() => void loadUsagePage()}
    >
      {t('error.retry')}
    </Button>
  )
  if (page.unread) {
    return (
      <Notice
        tone="amber"
        mark={<Icon icon={Alert02Icon} size={16} />}
        title={t('missing.unknown')}
        action={retry}
      >
        {t('missing.why', { names })}
      </Notice>
    )
  }
  return (
    <div role="status" className="k-u-note k-u-missing">
      <Icon icon={InformationCircleIcon} size={13} />
      <span>{t('missing.text', { names })}</span>
      {retry}
    </div>
  )
}
