import type { RefObject } from 'react'
import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { AlertDialog } from '@renderer/components/ui/alert-dialog'
import type { TerminalState } from '@renderer/stores/terminals'

/** "End this terminal?", asked over its pane before a terminal still running is closed. */
export function EndTerminal({
  container,
  closing,
  onCancel,
  onConfirm,
}: {
  container: RefObject<HTMLElement | null>
  /** The terminal it asks about; null while it asks nothing. */
  closing: TerminalState | null
  onCancel: () => void
  onConfirm: () => void
}) {
  const { t } = useTranslation(['terminal', 'common'])
  return (
    <AlertDialog open={!!closing} onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogPrimitive.Portal container={container}>
        <AlertDialogPrimitive.Backdrop className="kp-confirm app-region-no-drag" />
        <AlertDialogPrimitive.Popup className="kp-confirm__card" data-overlay-layer="">
          <AlertDialogPrimitive.Title>{t('closeDialog.title')}</AlertDialogPrimitive.Title>
          <AlertDialogPrimitive.Description>
            <Trans
              t={t}
              i18nKey="closeDialog.body"
              components={{
                title: <span className="kp-mono text-primary">{closing?.title}</span>,
              }}
            />
          </AlertDialogPrimitive.Description>
          <span className="kp-confirm__acts">
            <AlertDialogPrimitive.Close className="kp-btn">
              {t('common:actions.cancel')}
            </AlertDialogPrimitive.Close>
            <button type="button" className="kp-btn kp-btn--danger" onClick={onConfirm}>
              {t('closeDialog.confirm')}
            </button>
          </span>
        </AlertDialogPrimitive.Popup>
      </AlertDialogPrimitive.Portal>
    </AlertDialog>
  )
}
