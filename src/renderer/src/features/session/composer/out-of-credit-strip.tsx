import { useState } from 'react'
import { RefreshIcon, Wallet01Icon } from '@hugeicons/core-free-icons'
import { motion } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { ConfigOption } from '@shared/thread'
import { retrySession } from '@renderer/app/actions'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { errorMessage } from '@renderer/lib/host'
import { fadeExit } from '@renderer/lib/motion'
import { splitName } from './levels'
import { splitChoiceName } from './model-list'
import { modelOption, type Notice as CreditNotice } from './use-out-of-credit'
import { Glyph } from '@renderer/features/shell/glyph'
import { Notice } from './notice'

/** The strip at the top of the composer's box after a turn the provider refused for want of credit. */
export function OutOfCreditStrip({
  sessionId,
  notice,
  config,
  onSwitchModel,
}: {
  sessionId: string
  notice: CreditNotice
  config: readonly ConfigOption[]
  onSwitchModel: () => void
}) {
  const { t } = useTranslation(['composer', 'common'])
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const option = modelOption(config)
  const choice = option?.choices?.find((c) => c.value === notice.model)
  const name = notice.model && (choice ? splitChoiceName(choice)[1] : splitName(notice.model)[1])

  const retry = () => {
    setSending(true)
    setError(null)
    // Held after a success: the strip goes once the turn that starts reaches the replica.
    retrySession(sessionId).catch((e: unknown) => {
      setError(errorMessage(e))
      setSending(false)
    })
  }

  return (
    <Notice
      kind="out-of-credit"
      place="box"
      tone="warning"
      icon={Wallet01Icon}
      title={name ? t('outOfCredit.strip', { model: name }) : t('outOfCredit.stripNoModel')}
      error={error}
      busy={sending}
      buttons={[
        {
          id: 'retry',
          label: t('common:actions.retry'),
          main: true,
          disabled: sending,
          onPress: retry,
        },
        ...(option
          ? [{ id: 'switch-model', label: t('outOfCredit.switchModel'), onPress: onSwitchModel }]
          : []),
      ]}
    >
      <motion.div
        exit={fadeExit}
        className="kettu-credit flex w-full animate-in flex-wrap items-center gap-x-2.5 gap-y-1.5 fade-in animation-duration-(--duration-fast)"
      >
        <Glyph icon={Wallet01Icon} className="size-4 shrink-0 text-warning" />
        <div className="min-w-0 flex-[1_1_12rem] text-primary">
          <p>{name ? t('outOfCredit.strip', { model: name }) : t('outOfCredit.stripNoModel')}</p>
          {error && <p className="text-xs text-danger">{error}</p>}
        </div>
        <div className="ml-auto flex shrink-0 gap-1.5">
          <Button size="xs" variant="outline" disabled={sending} onClick={retry}>
            {sending ? <Spinner className="size-3" /> : <Glyph icon={RefreshIcon} />}
            {t('common:actions.retry')}
          </Button>
          {option && (
            <Button size="xs" variant="outline" onClick={onSwitchModel}>
              {t('outOfCredit.switchModel')}
            </Button>
          )}
        </div>
      </motion.div>
    </Notice>
  )
}
