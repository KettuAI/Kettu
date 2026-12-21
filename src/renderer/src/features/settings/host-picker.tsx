import { useRef, useState } from 'react'
import { Add01Icon, ArrowDown01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import {
  isAway,
  useHostsStore,
  useLocalHostLabel,
  useOtherHosts,
  type OtherHost,
} from '@renderer/stores/hosts'
import { AddHostDialog } from './host-add'
import { openHostSettings } from './host-sections'
import { connectionText, routeName } from './host-text'
import { HostIcon } from './remote-parts'

/**
 * The host whose sections the list's lower part shows: this computer or another host it connects
 * to. Each shows its system's logo, its name and its state; one away cannot be reached, so it is
 * listed but cannot be chosen. The last item adds another computer.
 */
export function HostPicker({ hostId }: { hostId: string | null }) {
  const { t } = useTranslation('settings')
  const hosts = useOtherHosts()
  const self = useHostsStore((s) => s.status?.self ?? null)
  const relayNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const keyFailed = useHostsStore((s) => s.status?.keyFailed === true)
  const selfTriggerLabel = useLocalHostLabel(t('hostPicker.selfUnnamed'))
  const [adding, setAdding] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const chosen = hostId === null ? null : hosts.find((host) => host.id === hostId)
  const state = (host: OtherHost) =>
    host.connection.state === 'online'
      ? `${connectionText(t, host)} · ${routeName(t, host, relayNodes)}`
      : connectionText(t, host)
  const platform = chosen ? chosen.platform : self?.platform
  return (
    <div className="kettu-settings__scope">
      <span className="ui-as-side__label">{t('hostPicker.label')}</span>
      <Dropdown
        items={[
          {
            label: self?.name ?? t('hostPicker.selfUnnamed'),
            description: t('hostPicker.selfUnnamed'),
            ...(self ? { logo: <HostIcon platform={self.platform} className="size-4" /> } : {}),
            checked: hostId === null,
            onSelect: () => openHostSettings(null),
          },
          ...hosts.map((host) => ({
            label: host.name,
            description: state(host),
            logo: <HostIcon platform={host.platform} className="size-4" />,
            checked: host.id === hostId,
            disabled: isAway(host.connection),
            onSelect: () => openHostSettings(host.id),
          })),
          {
            label: t('hosts.add.button'),
            icon: Add01Icon,
            divider: true,
            disabled: keyFailed,
            onSelect: () => setAdding(true),
          },
        ]}
        trigger={({ open, toggle }) => (
          <button
            ref={trigger}
            type="button"
            className="ui-ss-select k-select"
            aria-label={t('hostPicker.label')}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={toggle}
          >
            {platform && (
              <span className="k-select__lead">
                <HostIcon platform={platform} className="size-3.5" />
              </span>
            )}
            <span className="k-select__value">{chosen ? chosen.name : selfTriggerLabel}</span>
            <Icon icon={ArrowDown01Icon} size={14} />
          </button>
        )}
      />
      <AddHostDialog open={adding} onOpenChange={setAdding} finalFocus={trigger} />
    </div>
  )
}
