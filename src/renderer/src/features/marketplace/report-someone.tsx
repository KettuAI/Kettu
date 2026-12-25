// Reporting a person, a piece of feedback or the words left with a tip: a reason, and more if one
// has it. Only Kettu sees a report.

import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { MARKET_PEOPLE_LIMITS, type MarketReportReason } from '@shared/market-people'
import { DialogClose } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { SignInButton } from './market-account'
import { useSignedOut } from './use-my-account'
import {
  DialogPart,
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, Tray, TrayChoice } from './market-ui'
import { askPeople } from './people-data'

const REASONS = {
  author: ['fake', 'abuse', 'other'],
  issue: ['abuse', 'spam', 'other'],
  tip: ['abuse', 'spam', 'other'],
} as const satisfies Record<string, readonly MarketReportReason[]>

export function ReportSomeone({
  open,
  onOpenChange,
  about,
  id,
  name,
  face,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  about: 'author' | 'issue' | 'tip'
  /** A publisher's handle, or the id of the feedback or the tip. */
  id: string
  name: string
  face: ReactNode
}) {
  const scope = useHostScope()
  const { t } = useTranslation('marketplace')
  return (
    <MarketDialog open={open} onOpenChange={onOpenChange} width="note">
      <ReportSteps
        name={name}
        tile={face}
        reasons={REASONS[about]}
        onSend={async (reason, message) => {
          await askPeople(scope, {
            do: 'report',
            about,
            id,
            reason,
            ...(message ? { message } : {}),
          })
          onOpenChange(false)
          toast(t('market.report.done'), undefined, {
            tone: 'success',
            description: t('market.report.doneLine'),
          })
        }}
      />
    </MarketDialog>
  )
}

/** The steps every report has: which reason, and what one saw. */
export function ReportSteps<R extends MarketReportReason>({
  name,
  tile,
  reasons,
  limit = MARKET_PEOPLE_LIMITS.body,
  children,
  onSend,
}: {
  name: string
  tile: ReactNode
  reasons: readonly R[]
  limit?: number
  children?: ReactNode
  onSend: (reason: R, message: string) => Promise<void>
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const signedOut = useSignedOut()
  const [reason, setReason] = useState<R | null>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const send = async () => {
    if (reason === null || busy) return
    setBusy(true)
    setError(null)
    try {
      await onSend(reason, message.trim())
    } catch (e) {
      setError(errorMessage(e))
      setBusy(false)
    }
  }
  return (
    <>
      <MarketDialogHead
        tile={tile}
        title={t('market.report.title', { name })}
        line={t('market.report.line')}
      />
      <MarketDialogBody>
        {signedOut && <p>{t('report.signedOut')}</p>}
        <div role="radiogroup" aria-label={t('report.reason')}>
          <Tray>
            {reasons.map((one) => (
              <TrayChoice
                key={one}
                on={reason === one}
                title={t(`market.report.${one}`)}
                onSelect={() => setReason(one)}
              />
            ))}
          </Tray>
        </div>
        <DialogPart label={t('market.report.more')} optional>
          <label className="mkt-in mkt-in--area">
            <textarea
              rows={2}
              maxLength={limit}
              aria-label={t('market.report.more')}
              placeholder={t('market.report.morePlaceholder')}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
            />
          </label>
        </DialogPart>
        {children}
        <MarketDialogError>{error}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot>
        <DialogClose render={<MarketButton />}>{t('common:actions.cancel')}</DialogClose>
        {signedOut ? (
          <SignInButton />
        ) : (
          <MarketButton
            look="main"
            deed="get"
            busy={busy}
            disabled={reason === null}
            onClick={() => void send()}
          >
            {t('market.report.send')}
          </MarketButton>
        )}
      </MarketDialogFoot>
    </>
  )
}
