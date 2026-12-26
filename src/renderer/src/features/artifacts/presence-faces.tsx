import { useMemo } from 'react'
import { Globe02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { identityOf } from '@renderer/features/account/model'
import { useAccountStore } from '@renderer/stores/account'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  deviceAvatar,
  deviceIconOf,
  usePresenceLabels,
  type PresenceEntry,
  type PresenceFitResult,
  type ViewerPresence,
} from './presence-faces-model'
import './presence-faces.css'

/**
 * Who is here in the viewer bar: rendered from pre-fitted entries so coming, going, writing, and
 * following never shift any sibling button.
 */
export function PresenceFaces({
  entries,
  fit,
  presence,
  menuItems,
  onOpenShare,
}: {
  entries: readonly PresenceEntry[]
  fit: PresenceFitResult
  presence: ViewerPresence
  menuItems: MenuItem[]
  onOpenShare: (() => void) | null
}) {
  const { t } = useTranslation('artifacts')
  const status = useAccountStore((s) => s.status)
  const hideAccount = useSettingsStore((s) => s.settings.privacy.hideAccount)
  const identity = useMemo(() => identityOf(status), [status])
  const labels = usePresenceLabels(presence.agents, presence.agentWhere, presence.pageName)

  if (entries.length === 0 || (fit.shown.length === 0 && !fit.showMoreChip)) return null

  return (
    <span className="k-pfcs" role="group" aria-label={t('viewer.using')}>
      {fit.shown.map((entry) => {
        if (entry.kind === 'agent') {
          const { agent } = entry
          const isFollowing = presence.following === agent.sessionId
          const line1 = t('presence.tip.line', {
            who: labels.agentLabel(agent),
            what: labels.agentDoing(agent),
          })
          const line2 = t(isFollowing ? 'presence.tip.stopFollow' : 'presence.tip.follow')
          return (
            <Tooltip key={agent.sessionId}>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="k-pfc"
                    data-p={agent.sessionId}
                    data-agent={agent.agentId}
                    data-writing={agent.writingNow ? '' : undefined}
                    data-following={isFollowing ? '' : undefined}
                    aria-pressed={isFollowing}
                    aria-label={`${line1}, ${line2}`}
                    onClick={() => presence.onFollow(isFollowing ? null : agent.sessionId)}
                  />
                }
              >
                <span className="k-pfc__mark" aria-hidden>
                  <AgentMark agent={agent.agentId} size={14} hostId={agent.hostId} />
                </span>
              </TooltipTrigger>
              <TooltipContent>
                <span className="flex flex-col items-start">
                  <span>{line1}</span>
                  <span className="text-[11px] opacity-65">{line2}</span>
                </span>
              </TooltipContent>
            </Tooltip>
          )
        }

        if (entry.kind === 'device') {
          const { client } = entry
          const line1 = t('presence.tip.line', {
            who: labels.deviceLabel(client),
            what: labels.deviceDoing(client),
          })
          const line2 = t('presence.tip.visit')
          const badgeIcon = deviceIconOf(client)
          return (
            <Tooltip key={entry.id}>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="k-pfc k-pfc--device"
                    data-p={entry.id}
                    aria-label={`${line1}, ${line2}`}
                    onClick={() => presence.onVisitDevice(client)}
                  />
                }
              >
                {deviceAvatar(identity, hideAccount)}
                <span className="k-pfc__dv" aria-hidden>
                  <Icon icon={badgeIcon} size={10} />
                </span>
              </TooltipTrigger>
              <TooltipContent>
                <span className="flex flex-col items-start">
                  <span>{line1}</span>
                  <span className="text-[11px] opacity-65">{line2}</span>
                </span>
              </TooltipContent>
            </Tooltip>
          )
        }

        const line1 = t('board.visitors.count', { count: entry.count })
        const line2 = t('presence.tip.share')
        return (
          <Tooltip key="visitors">
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="k-pfc k-pfc--visitors"
                  data-p="visitors"
                  aria-label={`${line1}, ${line2}`}
                  onClick={() => onOpenShare?.()}
                />
              }
            >
              <Icon icon={Globe02Icon} size={12} />
              <span>{entry.count}</span>
            </TooltipTrigger>
            <TooltipContent>
              <span className="flex flex-col items-start">
                <span>{line1}</span>
                <span className="text-[11px] opacity-65">{line2}</span>
              </span>
            </TooltipContent>
          </Tooltip>
        )
      })}

      {fit.showMoreChip && fit.overflow > 0 && (
        <Dropdown
          align="end"
          title={t('viewer.using')}
          items={menuItems}
          trigger={({ open, toggle }) => (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="k-pfc k-pfc--more"
                    data-p="more"
                    aria-haspopup="menu"
                    aria-expanded={open}
                    aria-label={t('presence.moreOthers', { count: fit.overflow })}
                    onClick={toggle}
                  />
                }
              >
                {`+${fit.overflow}`}
              </TooltipTrigger>
              <TooltipContent>{t('presence.moreOthers', { count: fit.overflow })}</TooltipContent>
            </Tooltip>
          )}
        />
      )}
    </span>
  )
}
