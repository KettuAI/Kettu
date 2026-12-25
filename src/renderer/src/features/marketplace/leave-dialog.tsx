// Asks before something installed is taken away: what goes with it, and how to get it back.

import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { errorMessage } from '@renderer/lib/host'
import {
  DialogPart,
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, Tray, TrayLine } from './market-ui'
import type { RemovedRow } from './uninstall-parts'

export function LeaveDialog({
  open,
  onOpenChange,
  tile,
  name,
  kindLabel,
  far = false,
  title,
  rows = [],
  note,
  extra,
  confirm,
  action,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  tile: ReactNode
  name: string
  /** The line under the title: its kind, and the computer where there are several. */
  kindLabel?: ReactNode
  /** For something that never put files on the computer, which is removed rather than uninstalled. */
  far?: boolean
  title?: string
  /** What goes with it. */
  rows?: readonly RemovedRow[]
  /** How to get it back; null for something that can not come back by itself. */
  note?: ReactNode
  /** What else it is worth knowing first, such as what stops working without it. */
  extra?: ReactNode
  confirm?: string
  action: () => Promise<void>
}) {
  const { t } = useTranslation('marketplace')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const go = async () => {
    setBusy(true)
    setError(null)
    try {
      await action()
      onOpenChange(false)
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <MarketDialog
      surface="confirm"
      width="small"
      open={open}
      onOpenChange={(next) => {
        if (busy) return
        setError(null)
        onOpenChange(next)
      }}
    >
      <MarketDialogHead
        tile={tile}
        title={title ?? t(far ? 'market.leave.remove' : 'market.leave.uninstall', { name })}
        line={kindLabel}
      />
      <MarketDialogBody>
        {extra}
        {rows.length > 0 && (
          <DialogPart label={t('market.leave.also')}>
            <Tray>
              {rows.map((row) => (
                <TrayLine key={row.key} icon={row.icon} title={row.title} line={row.note} />
              ))}
            </Tray>
          </DialogPart>
        )}
        {note !== null && <p>{note ?? t('market.leave.undoLine')}</p>}
        <MarketDialogError>{error}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton disabled={busy} onClick={() => onOpenChange(false)}>
          {t('market.do.cancel')}
        </MarketButton>
        <MarketButton look="danger" busy={busy} onClick={() => void go()}>
          {confirm ?? t(far ? 'market.do.remove' : 'market.do.uninstall')}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}
