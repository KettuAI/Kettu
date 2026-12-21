import { useState, type FormEvent, type ReactNode } from 'react'
import { Shield01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { DEVICE_NAME_CHARS } from '@shared/remote/device'
import { hostDisplayName, type HostStatus } from '@shared/remote/hosts'
import { Icon } from '@renderer/components/affect/app-shell'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { useHostsStore } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'
import { changeHost, hostHasDualRelay, mainRelayOrigin, platformName, routeText } from './host-text'
import { Pill, SetButton } from './controls'
import { DeviceTile, HostIcon } from './remote-parts'
import {
  DIALOG_FIELD,
  SettingsDialogBody,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from './settings-dialog'

/**
 * Confirmation screen shown right after adding or updating a computer.
 * New connections are strictly one-way (this computer -> target computer) with no reverse-pairing
 * shortcut; this computer's display name on the target can be edited before finishing.
 */
export function Added({
  host,
  updated = false,
  title,
  note,
  onDone,
}: {
  host: HostStatus
  /** True when the link updated an already-paired host rather than adding a new one. */
  updated?: boolean
  /** The dialog's title, when it is not the default connected title. */
  title?: string
  /** Optional supplemental note rendered below the connection callout. */
  note?: ReactNode
  onDone: () => void
}) {
  const { t } = useTranslation('settings')
  const relayNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const mainRelayUrl = mainRelayOrigin(relayNodes)
  const customSelfName = useSettingsStore((s) => s.settings.remote.name)
  const selfName =
    useHostsStore((s) => customSelfName ?? s.status?.self.name) || t('hosts.self.label')
  const displayName = hostDisplayName(host)
  const dualRelay = hostHasDualRelay(host, mainRelayUrl, relayNodes)
  const [name, setName] = useState(host.deviceName)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const trimmed = name.trim()
  const valid = updated || (trimmed.length > 0 && [...trimmed].length <= DEVICE_NAME_CHARS)
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!valid || busy) return
    if (updated || trimmed === host.deviceName) return onDone()
    setBusy(true)
    const failed = await changeHost(t, host, () => window.kettu.hosts.rename(host.id, trimmed))
    if (!failed) return onDone()
    setError(failed)
    setBusy(false)
  }
  const summaryParts = [
    platformName(host.platform),
    host.version.trim() ? t('hosts.version', { version: host.version.trim() }) : null,
    routeText(t, host, mainRelayUrl, relayNodes),
    dualRelay ? t('hosts.via.dualRelayBadge') : null,
  ].filter((part): part is string => !!part)

  return (
    <form className="contents" onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader
        title={
          title ??
          t(updated ? 'hosts.add.updated' : 'hosts.add.connectedTitle', { name: displayName })
        }
      />
      <SettingsDialogBody>
        <div className="k-inset kettu-sd__row">
          <DeviceTile large icon={<HostIcon platform={host.platform} />} />
          <span className="ui-sg-label">
            <b className="k-row-title">
              <span className="k-name">{displayName}</span>
              <Pill tone="success">{t('hosts.add.connectedPill')}</Pill>
            </b>
            <small>{summaryParts.join(' \u00b7 ')}</small>
          </span>
        </div>
        {updated ? (
          <p className="kettu-sd__text">{t('hosts.add.updatedBody', { name: displayName })}</p>
        ) : (
          <div className="k-inset k-inset--callout k-inset--info">
            <Icon icon={Shield01Icon} size={16} />
            <span>
              <Trans
                t={t}
                i18nKey="hosts.add.oneWayCallout"
                values={{ self: selfName, target: displayName }}
                components={{ strong: <strong /> }}
              />
            </span>
          </div>
        )}
        {note}
        {!updated && (
          <SettingsField
            label={t('hosts.add.nameLabel', { name: displayName })}
            htmlFor="host-device-name"
            hint={
              error ? (
                <span className="kettu-sd__error">{error}</span>
              ) : (
                t('hosts.add.nameHint', { name: displayName })
              )
            }
          >
            <input
              id="host-device-name"
              value={name}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              className={DIALOG_FIELD}
              aria-invalid={!valid || error !== null || undefined}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => {
                setName(event.target.value)
                setError(null)
              }}
            />
          </SettingsField>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <SetButton
          size="md"
          variant="primary"
          type="submit"
          autoFocus={updated}
          disabled={!valid || busy}
          icon={busy ? <TurnDots phase="working" className="size-3" /> : undefined}
        >
          {t('hosts.add.done')}
        </SetButton>
      </SettingsDialogFooter>
    </form>
  )
}
