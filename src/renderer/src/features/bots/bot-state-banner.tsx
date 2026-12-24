// What a Bot's page says while it takes no new work: paused, relocated to another computer,
// or its home computer offline as seen from another computer (with explicit local takeover).

import { useState } from 'react'
import {
  ArrowRight01Icon,
  PauseIcon,
  PlayIcon,
  Shield01Icon,
  WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { harnessOf } from '@shared/agents'
import { rawBotIdFromKey, scopedBotIdForHost } from '@shared/bot-sidebar-dedupe'
import { botGrantHoldPage } from '@shared/bot-settings-sections'
import type { BotView } from '@shared/bots'
import type { ConfigSyncBotTakeoverFallback } from '@shared/config-sync'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import { DialogLedger, DialogSub } from '@renderer/components/ui/dialog-parts'
import { InputGroup, InputGroupTextarea } from '@renderer/components/ui/input-group'
import { toast } from '@renderer/components/ui/toast'
import { useHostInfo } from '@renderer/features/session/composer/host-info'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { HostAwayAction } from '@renderer/features/shell/host-away-action'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { useConfigSyncStore } from '@renderer/stores/config-sync'
import { isAway, useOtherHost, type OtherHost } from '@renderer/stores/hosts'
import { openBot, openBotManage } from '@renderer/stores/view'

function buildTakeoverFallback(bot: BotView): ConfigSyncBotTakeoverFallback {
  const safeAvatar =
    bot.avatar.kind === 'image'
      ? ({ kind: 'preset', preset: 'fox', palette: 'fox' } as const)
      : bot.avatar
  return {
    name: bot.name,
    handle: bot.handle,
    description: bot.description,
    avatar: safeAvatar,
    agentId: harnessOf(bot.agentId),
    model: bot.model,
    effort: bot.effort,
    roleMarkdown: bot.roleMarkdown,
    limits: bot.limits,
  }
}

export function BotStateBanner({
  bot,
  home,
  hostName,
  offline,
}: {
  bot: BotView
  /** The Bot's home computer when it is another one; null for this computer. */
  home: OtherHost | null
  hostName: string
  offline?: boolean
}) {
  const { t } = useTranslation('bots')
  const setPaused = useBotsStore((s) => s.setPaused)
  const takeoverBot = useConfigSyncStore((s) => s.takeoverBot)
  const [takeoverOpen, setTakeoverOpen] = useState(false)
  const [takingOver, setTakingOver] = useState(false)
  const rawId = rawBotIdFromKey(bot.id)
  const relocatedTargetId = bot.relocatedTo?.hostId
    ? scopedBotIdForHost(bot.relocatedTo.hostId, rawId)
    : null
  const relocatedTargetExists = useBotsStore((s) =>
    relocatedTargetId ? Boolean(s.byId[relocatedTargetId]) : false,
  )
  const here = useHostInfo(null)
  const relocatedHost = useOtherHost(bot.relocatedTo?.hostId ?? null)
  const hasActiveLocalCopy = useBotsStore((s) => {
    const local = s.byId[rawId]
    return Boolean(local && (s.homes[rawId] ?? null) === null && !local.relocatedTo)
  })
  const relocatedPlatform =
    relocatedHost?.platform ?? (home !== null && hasActiveLocalCopy ? here.platform : '')
  const isHostOffline = offline ?? Boolean(home && isAway(home.connection))

  const handleTakeover = async () => {
    if (takingOver) return
    setTakeoverOpen(false)
    setTakingOver(true)
    try {
      const takenId = await takeoverBot(rawId, buildTakeoverFallback(bot))
      openBot(takenId)
      toast(t('state.takeoverDone', { name: bot.name }), undefined, { tone: 'success' })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setTakingOver(false)
    }
  }

  if (isHostOffline) {
    return (
      <>
        <div role="status" className="kbb-banner" data-tone="warn">
          <Glyph icon={WifiDisconnected01Icon} size={16} />
          <span className="kbb-banner__text">
            <b>{t('state.offlineTitle', { host: hostName })}</b>
            {' · '}
            {t('state.offlineBody', { host: hostName, name: bot.name })}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={takingOver}
            onClick={() => setTakeoverOpen(true)}
          >
            <HostIcon platform={here.platform} className="size-3.5" />
            {t('state.takeoverHere')}
          </Button>
          {home && (
            <HostAwayAction
              connection={home.connection}
              hostId={home.id}
              isWsl={home.wsl !== undefined}
            />
          )}
        </div>
        <AlertDialog open={takeoverOpen} onOpenChange={setTakeoverOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t('state.takeoverTitle', { name: bot.name })}</AlertDialogTitle>
              <AlertDialogDescription>
                {t('state.takeoverBody', { name: bot.name, host: hostName })}
              </AlertDialogDescription>
              <DialogSub>{t('state.takeoverSub', { host: hostName })}</DialogSub>
            </AlertDialogHeader>
            <DialogLedger
              rows={[
                {
                  label: t('state.takeoverLedgerRestore'),
                  items: [t('state.takeoverLedgerRestoreItem')],
                },
                {
                  label: t('delete.stays'),
                  items: [t('state.takeoverLedgerStaysItem', { host: hostName })],
                },
                {
                  label: t('state.takeoverLedgerReconnect'),
                  items: [t('state.takeoverLedgerReconnectItem')],
                },
              ]}
            />
            <AlertDialogFooter>
              <AlertDialogCancel>{t('create.cancel')}</AlertDialogCancel>
              <AlertDialogAction onClick={() => void handleTakeover()}>
                {t('state.takeoverConfirm')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>
    )
  }

  if (bot.relocatedTo) {
    const newHostName = bot.relocatedTo.hostName ?? t('state.relocatedOtherComputer')
    return (
      <div role="status" className="kbb-banner" data-tone="warn">
        <HostIcon platform={relocatedPlatform} className="size-4" />
        <span className="kbb-banner__text">
          <b>{t('state.relocatedTitle', { host: newHostName })}</b>
          {' · '}
          {t('state.relocatedBody', { name: bot.name, host: newHostName })}
        </span>
        {relocatedTargetId && relocatedTargetExists && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => openBot(relocatedTargetId)}
          >
            <Glyph icon={ArrowRight01Icon} size={14} data-icon="inline-start" />
            {t('state.relocatedOpenNew', { host: newHostName })}
          </Button>
        )}
      </div>
    )
  }

  const held = bot.grantHolds ?? []
  if (!bot.paused && held[0]) {
    const page = botGrantHoldPage(held[0])
    return (
      <div role="status" className="kbb-banner" data-tone="warn">
        <Glyph icon={Shield01Icon} size={16} />
        <span className="kbb-banner__text">
          <b>{t('held.bannerTitle', { name: bot.name })}</b>
          {' · '}
          {t('held.bannerBody', { count: held.length })}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => openBotManage(bot.id, page)}
        >
          {t('held.review')}
        </Button>
      </div>
    )
  }

  if (!bot.paused) return null
  return (
    <div role="status" className="kbb-banner">
      <Glyph icon={PauseIcon} size={16} />
      <span className="kbb-banner__text">
        <b>{t('state.pausedTitle', { name: bot.name })}</b>
        {' · '}
        {bot.external
          ? t('external.away.paused')
          : bot.activeCount > 0
            ? t('state.pausedBodyActive', { count: bot.activeCount })
            : t('state.pausedBody')}
      </span>
      <Button
        type="button"
        size="sm"
        onClick={() =>
          void setPaused(bot.id, false).catch((error: unknown) =>
            toast(errorMessage(error), undefined, { tone: 'warning' }),
          )
        }
      >
        <Glyph icon={PlayIcon} size={14} data-icon="inline-start" />
        {t('resume')}
      </Button>
    </div>
  )
}

/** The composer's place while the Bot takes no new work: the box, dimmed, saying why. */
export function BotLockedComposer({ placeholder }: { placeholder: string }) {
  return (
    <div className="kbb-locked">
      <InputGroup variant="composer" data-disabled>
        <InputGroupTextarea
          rows={1}
          disabled
          aria-label={placeholder}
          placeholder={placeholder}
          className="min-h-(--composer-min) py-[15px] pl-4 text-(length:--thread-prose-size) leading-(--line-height-prose-user) md:text-(length:--thread-prose-size)"
        />
      </InputGroup>
    </div>
  )
}
