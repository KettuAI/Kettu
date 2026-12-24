// What an external Bot's page says while its account takes no messages, and signing in again.

import { useState } from 'react'
import { AlertCircleIcon, InternetIcon, Login01Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotView } from '@shared/bots'
import { EXTERNAL_NAMES, type ExternalProvider, type ExternalState } from '@shared/external-bots'
import { Trans } from '@renderer/components/trans'
import { Button } from '@renderer/components/ui/button'
import { Glyph } from '@renderer/features/shell/glyph'
import { syncTime, useRetry } from './account'
import { SignInAgainDialog } from './sign-in-dialog'

export function ExternalStateBanner({
  bot,
  provider,
  state,
  hostId,
}: {
  bot: BotView
  provider: ExternalProvider
  state: Exclude<ExternalState, 'ready'>
  hostId: string | null
}) {
  const { t } = useTranslation('bots')
  const [signingIn, setSigningIn] = useState(false)
  const { busy, retry } = useRetry(bot.id)
  const name = EXTERNAL_NAMES[provider]
  const bold = { b: <b /> }
  const syncedAt = bot.externalState?.syncedAt ?? null

  if (state === 'unreachable') {
    return (
      <div role="status" className="kbb-banner">
        <Glyph icon={InternetIcon} size={16} />
        <span className="kbb-banner__text" title={bot.externalState?.detail ?? undefined}>
          <Trans t={t} i18nKey="external.away.unreachable" values={{ name }} components={bold} />
          {syncedAt !== null && t('external.away.synced', { time: syncTime(syncedAt) })}
        </span>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={retry}>
          <Glyph icon={RefreshIcon} size={14} data-icon="inline-start" />
          {t('external.away.retry')}
        </Button>
      </div>
    )
  }
  return (
    <>
      <div role="status" className="kbb-banner" data-tone="warn">
        <Glyph icon={AlertCircleIcon} size={16} />
        <span className="kbb-banner__text">
          <Trans t={t} i18nKey="external.away.signedOut" values={{ name }} components={bold} />
        </span>
        <Button type="button" size="sm" variant="outline" onClick={() => setSigningIn(true)}>
          <Glyph icon={Login01Icon} size={14} data-icon="inline-start" />
          {t('external.away.signIn')}
        </Button>
      </div>
      <SignInAgainDialog
        bot={bot}
        provider={provider}
        hostId={hostId}
        open={signingIn}
        onOpenChange={setSigningIn}
      />
    </>
  )
}
