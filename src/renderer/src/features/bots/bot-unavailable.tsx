// Calm unavailable / loading / offline state shown inside BotWorkbench when a navigated Bot ID
// cannot be resolved right now (host offline, still loading, or missing), preserving sheet width
// and sidebar layout instead of falling back to the "New Bot" onboarding screen.

import {
  AlertCircleIcon,
  ArrowLeft01Icon,
  RefreshIcon,
  WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { resolveBotUnavailableKind } from '@shared/bot-nav'
import { back } from '@renderer/app/history'
import { Button } from '@renderer/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@renderer/components/ui/empty'
import { Glyph } from '@renderer/features/shell/glyph'
import { SHEET } from '@renderer/features/shell/sheet'
import { TopBar } from '@renderer/features/shell/top-bar'
import { cn } from '@renderer/lib/utils'
import { useViewStore } from '@renderer/stores/view'

export function BotUnavailable({
  hostId,
  hostName,
  offline,
  hostLoading,
  botsLoaded,
  retrying,
  onRetry,
}: {
  hostId: string | null
  hostName: string | null
  offline: boolean
  hostLoading: boolean
  botsLoaded: boolean
  retrying: boolean
  onRetry: () => void
}) {
  const { t } = useTranslation('bots')
  const canGoBack = useViewStore((s) => s.history.back.length > 0)
  const kind = resolveBotUnavailableKind({
    hostId,
    hostOffline: offline,
    hostLoading,
    botsLoaded,
  })

  const icon =
    kind === 'offline' ? (
      <Glyph icon={WifiDisconnected01Icon} size={20} />
    ) : kind === 'loading' ? (
      <Glyph icon={RefreshIcon} size={20} className="animate-spin" />
    ) : (
      <Glyph icon={AlertCircleIcon} size={20} />
    )

  const title =
    kind === 'offline'
      ? t('unavailable.offlineTitle', { host: hostName ?? t('state.relocatedOtherComputer') })
      : kind === 'loading'
        ? t('unavailable.loadingTitle')
        : t('unavailable.title')

  const description =
    kind === 'offline'
      ? t('unavailable.offlineBody', { host: hostName ?? t('state.relocatedOtherComputer') })
      : kind === 'loading'
        ? hostId !== null && hostName
          ? t('unavailable.loadingHostBody', { host: hostName })
          : t('unavailable.loadingBody')
        : t('unavailable.body')

  return (
    <div
      data-kettu-region="bot"
      data-bot-unavailable={kind}
      className={cn('kbw-chat-sheet flex flex-col', SHEET)}
    >
      <TopBar>{null}</TopBar>
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <Empty className="max-w-sm">
          <EmptyHeader>
            <EmptyMedia variant="icon">{icon}</EmptyMedia>
            <EmptyTitle>{title}</EmptyTitle>
            <EmptyDescription>{description}</EmptyDescription>
          </EmptyHeader>
          {(kind === 'unavailable' || canGoBack) && (
            <EmptyContent className="flex-row flex-wrap justify-center gap-2">
              {canGoBack && (
                <Button type="button" variant="outline" size="sm" onClick={back}>
                  <Glyph icon={ArrowLeft01Icon} size={14} data-icon="inline-start" />
                  {t('unavailable.goBack')}
                </Button>
              )}
              {kind === 'unavailable' && (
                <Button type="button" size="sm" disabled={retrying} onClick={onRetry}>
                  <Glyph
                    icon={RefreshIcon}
                    size={14}
                    data-icon="inline-start"
                    className={cn(retrying && 'animate-spin')}
                  />
                  {t('unavailable.retry')}
                </Button>
              )}
            </EmptyContent>
          )}
        </Empty>
      </div>
    </div>
  )
}
