// What a Bot's page says while it takes no new work: paused, or its home computer offline as seen
// from another computer. The banner sits under the top bar; the composer stays, dimmed.

import { PauseIcon, PlayIcon, WifiDisconnected01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotView } from '@shared/bots'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { InputGroup, InputGroupTextarea } from '@renderer/components/ui/input-group'
import { toast } from '@renderer/components/ui/toast'
import { HostAwayAction } from '@renderer/features/shell/host-away-action'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, type OtherHost } from '@renderer/stores/hosts'

export function BotStateBanner({
  bot,
  home,
  hostName,
}: {
  bot: BotView
  /** The Bot's home computer when it is another one; null for this computer. */
  home: OtherHost | null
  hostName: string
}) {
  const { t } = useTranslation('bots')
  const setPaused = useBotsStore((s) => s.setPaused)
  if (home && isAway(home.connection)) {
    return (
      <div role="status" className="kbb-banner" data-tone="warn">
        <Icon icon={WifiDisconnected01Icon} size={16} />
        <span className="kbb-banner__text">
          <b>{t('state.offlineTitle', { host: hostName })}</b>
          {' · '}
          {t('state.offlineBody', { host: hostName, name: bot.name })}
        </span>
        <HostAwayAction connection={home.connection} />
      </div>
    )
  }
  if (!bot.paused) return null
  return (
    <div role="status" className="kbb-banner">
      <Icon icon={PauseIcon} size={16} />
      <span className="kbb-banner__text">
        <b>{t('state.pausedTitle', { name: bot.name })}</b>
        {' · '}
        {bot.activeCount > 0
          ? t('state.pausedBodyActive', { count: bot.activeCount })
          : t('state.pausedBody')}
      </span>
      <Button
        type="button"
        size="sm"
        icon={<Icon icon={PlayIcon} size={14} />}
        onClick={() =>
          void setPaused(bot.id, false).catch((error: unknown) =>
            toast(errorMessage(error), undefined, { tone: 'warning' }),
          )
        }
      >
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
          className="min-h-(--composer-min) py-[15px] pl-4 text-prose leading-[22px] md:text-prose"
        />
      </InputGroup>
    </div>
  )
}
