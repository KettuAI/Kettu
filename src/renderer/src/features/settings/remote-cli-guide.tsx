import { useEffect, useState } from 'react'
import { Copy01Icon, InformationCircleIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { useHostContext } from '@renderer/lib/host-features'
import { isWeb } from '@renderer/lib/platform'
import { SetButton } from './controls'
import { copyText } from './remote-web-admin'

export interface CliGuideCommand {
  command: string
  label: string
}

/**
 * Card footer shown in read-only remote access states: explains why controls are locked and, for
 * headless daemons, provides one-click copyable `kettu` CLI commands.
 */
export function RemoteCliGuide({
  summary,
  commands,
  embedded = false,
}: {
  summary: string
  commands?: readonly CliGuideCommand[]
  embedded?: boolean
}) {
  return (
    <div className={embedded ? 'k-cli-guide k-cli-guide--embedded' : 'k-block k-cli-guide'}>
      <div className="k-cli-guide__head">
        <span className="k-cli-guide__icon" aria-hidden>
          <Icon icon={InformationCircleIcon} size={14} />
        </span>
        <span className="k-cli-guide__summary">{summary}</span>
      </div>
      {commands && commands.length > 0 && (
        <ul className="k-inset k-list k-cli-guide__list">
          {commands.map((item) => (
            <CliCommandRow key={item.command} item={item} />
          ))}
        </ul>
      )}
    </div>
  )
}

function CliCommandRow({ item }: { item: CliGuideCommand }) {
  const { t } = useTranslation('settings')
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <li className="k-list__row k-cli-guide__row">
      <span className="k-cli-guide__text">
        <code data-selectable="" className="k-mono k-cli-guide__cmd" title={item.command}>
          {item.command}
        </code>
        <span className="k-cli-guide__label">{item.label}</span>
      </span>
      <SetButton
        size="sm"
        icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={13} />}
        onClick={() => {
          void copyText(item.command).then((ok) => {
            if (ok) setCopied(true)
          })
        }}
      >
        {copied ? t('remote.pair.copied') : t('remote.cliGuide.copy')}
      </SetButton>
    </li>
  )
}

/** Footer inside the Devices card on headless daemons when web pairing is not yet authorized. */
export function DevicesCliGuide({ embedded = false }: { embedded?: boolean }) {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const hostName = onHost.host ?? ''
  const commands: CliGuideCommand[] = [
    { command: 'kettu pair', label: t('remote.cliGuide.cmdPair') },
    ...(isWeb ? [{ command: 'kettu web-admin on', label: t('remote.cliGuide.cmdWebAdmin') }] : []),
  ]
  const summary = t(
    isWeb
      ? hostName
        ? 'remote.cliGuide.pairWeb'
        : 'remote.cliGuide.pairWebGeneric'
      : hostName
        ? 'remote.cliGuide.pairDaemon'
        : 'remote.cliGuide.pairDaemonGeneric',
    { host: hostName },
  )
  return <RemoteCliGuide summary={summary} commands={commands} embedded={embedded} />
}
