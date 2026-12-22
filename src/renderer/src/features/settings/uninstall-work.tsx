// What uninstalling Kettu on an SSH or WSL host would stop, in the dialog that removes the host.

import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { DialogNote } from '@renderer/components/ui/dialog-parts'
import { Spinner } from '@renderer/components/ui/spinner'
import type { HostWorkCheck } from './host-work'

export function UninstallWork({
  check,
  name,
  disabled,
}: {
  check: HostWorkCheck
  name: string
  disabled: boolean
}) {
  const { t } = useTranslation(['settings', 'common'])
  if (check.state === 'checking') {
    return (
      <div role="status" className="flex items-center gap-2 text-xs text-secondary">
        <Spinner aria-hidden className="size-3.5" />
        {t('hosts.page.uninstall.checking', { name })}
      </div>
    )
  }
  if (check.state === 'failed') {
    return (
      <DialogNote tone="warn" role="alert">
        <span className="flex items-center gap-3">
          <span className="min-w-0 flex-1">{t('hosts.page.uninstall.checkFailed', { name })}</span>
          <Button variant="outline" size="dialog" disabled={disabled} onClick={check.retry}>
            {t('hosts.page.uninstall.checkAgain')}
          </Button>
        </span>
      </DialogNote>
    )
  }
  const { turns, terminals, backgroundProcesses, systemdCgroupKill } = check.work
  const items = [...turns, ...terminals, ...backgroundProcesses]
  if (items.length === 0) return null
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-xs text-secondary">
        {items.length > turns.length
          ? t('hosts.page.uninstall.activeWork', { name })
          : turns.length === 1
            ? t('hosts.page.uninstall.turnsSingle', { name })
            : t('hosts.page.uninstall.turns', { name, count: turns.length })}
      </p>
      <ul className="flex flex-col gap-1 rounded-code bg-subtle px-3 py-2.5 text-ui text-primary">
        {items.map((item, i) => (
          <li key={i} className="truncate" title={item}>
            {item}
          </li>
        ))}
      </ul>
      {(backgroundProcesses.length > 0 || systemdCgroupKill) && (
        <DialogNote tone="warn">
          {systemdCgroupKill
            ? t('hosts.page.kettu.confirmCgroupWarning')
            : t('hosts.page.kettu.confirmBackgroundWarning')}
        </DialogNote>
      )}
    </div>
  )
}
