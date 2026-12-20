// Add host's WSL tab (Windows only): lists local WSL distributions discovered via `wsl.exe`,
// validates WSL 2 compatibility, lets the user pick a startup policy, and connects or links
// existing paired WSL hosts in place.

import { useId, useMemo, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowUpRight01Icon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { WslDistro, WslDistros, WslStartupMode, WslStep } from '@shared/remote/hosts'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { DialogClose } from '@renderer/components/ui/dialog'
import { PANEL } from '@renderer/features/session/entries/helpers'
import { useAccountStore } from '@renderer/stores/account'
import {
  FindField,
  IconAction,
  LinkButton,
  LoadingDots,
  Pill,
  Segmented,
  SetButton,
  Skel,
} from './controls'
import { SettingsDialogBody, SettingsDialogFooter, SettingsDialogHeader } from './settings-dialog'
import type { AddHostFailure } from './ssh-adding'
import { matchDistros, type WslAdding, type WslRun } from './wsl-adding'

const FILTER_FROM = 8

function stepLabel(t: TFunction<'settings'>, step: WslStep | undefined): string {
  switch (step?.step) {
    case 'waking':
      return t('hosts.add.wsl.steps.waking')
    case 'installing':
      return t('hosts.add.wsl.steps.installing', { version: step.version })
    case 'updating':
      return t('hosts.add.wsl.steps.updating', { from: step.from, to: step.to })
    case 'adding':
      return t('hosts.add.wsl.steps.adding')
    case 'opening':
      return t('hosts.add.wsl.steps.opening')
    default:
      return t('hosts.add.wsl.steps.connecting')
  }
}

export function WslListBody({
  adding,
  tabs,
  onOpenHost,
}: {
  adding: WslAdding
  tabs?: ReactNode
  onOpenHost: (id: string) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const labelId = useId()
  const refresh = useRefresh()
  const [query, setQuery] = useState('')
  const { distros, checked, runs, startup, setStartup } = adding
  const list = useMemo(() => (distros?.state === 'ok' ? distros.distros : []), [distros])
  const shown = useMemo(() => matchDistros(list, query), [list, query])
  const started = Object.keys(runs).length > 0
  const count = list.filter((d) => d.version === 2 && !d.hostId && checked.has(d.name)).length

  return (
    <>
      <SettingsDialogHeader title={t('hosts.add.title')} />
      <SettingsDialogBody>
        {tabs}
        <section aria-labelledby={labelId} className="kettu-sd__field">
          <div className="kettu-sd__machines-head">
            <h3 id={labelId} className="kettu-sd__label">
              {t('hosts.add.wsl.list.label')}
            </h3>
            {distros && (
              <IconAction
                label={t('hosts.add.wsl.list.refresh')}
                icon={refresh.phase === 'done' ? Tick02Icon : RefreshIcon}
                busy={refresh.phase === 'turning'}
                onClick={() => void refresh.run(adding.read)}
              />
            )}
          </div>
          {list.length > FILTER_FROM && (
            <FindField
              value={query}
              onChange={setQuery}
              label={t('hosts.add.wsl.list.filter')}
              clearLabel={t('hosts.add.wsl.list.clearFilter')}
            />
          )}
          <DistroList
            distros={distros}
            shown={shown}
            query={query}
            row={(distro) => (
              <DistroRow
                key={distro.name}
                distro={distro}
                run={runs[distro.name]}
                checked={checked.has(distro.name)}
                onCheck={(on) => adding.setChecked(distro.name, on)}
                onRetry={() => adding.retry(distro.name)}
                onOpenHost={onOpenHost}
              />
            )}
          />
        </section>
        {list.some((d) => d.version === 2 && !d.hostId) && (
          <div className="kettu-sd__field">
            <span className="kettu-sd__label">{t('hosts.add.wsl.startup.label')}</span>
            <Segmented<WslStartupMode>
              label={t('hosts.add.wsl.startup.label')}
              value={startup}
              onChange={setStartup}
              options={[
                { value: 'on_launch', label: t('hosts.page.wsl.startup.on_launch') },
                { value: 'on_demand', label: t('hosts.page.wsl.startup.on_demand') },
                { value: 'manual', label: t('hosts.page.wsl.startup.manual') },
              ]}
            />
            <p className="kettu-sd__hint">{t(`hosts.page.wsl.startup.hint.${startup}`)}</p>
          </div>
        )}
        <p className="kettu-sd__hint">{t('hosts.add.wsl.note')}</p>
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t(started ? 'common:actions.close' : 'common:actions.cancel')}
        </DialogClose>
        <SetButton size="md" variant="primary" disabled={count === 0} onClick={adding.addChecked}>
          {count > 0 ? t('hosts.add.wsl.list.addCount', { count }) : t('hosts.add.add')}
        </SetButton>
      </SettingsDialogFooter>
    </>
  )
}

function DistroList({
  distros,
  shown,
  query,
  row,
}: {
  distros: WslDistros | null
  shown: WslDistro[]
  query: string
  row: (distro: WslDistro) => ReactNode
}) {
  const { t } = useTranslation('settings')
  if (distros === null) {
    return (
      <ul
        aria-busy="true"
        aria-label={t('hosts.add.wsl.list.loading')}
        className="kettu-sd__machines"
      >
        {[120, 96].map((width) => (
          <li key={width} className="kettu-sd__machine">
            <span className="kettu-sd__machine-line">
              <span className="kettu-sd__machine-mark">
                <Skel shape="check" />
              </span>
              <span className="ui-sg-label k-lines">
                <Skel width={width} />
                <Skel width={width + 36} />
              </span>
            </span>
          </li>
        ))}
      </ul>
    )
  }
  if (distros.state === 'failed') {
    return (
      <p role="alert" className="kettu-sd__error kettu-sd__machines-note" data-selectable="">
        {distros.reason === 'wsl_missing' ? (
          <Trans
            t={t}
            i18nKey="hosts.add.wsl.errors.missing"
            components={{ code: <code className="k-code" /> }}
          />
        ) : (
          t('hosts.add.wsl.list.failed', { detail: distros.detail ?? '' })
        )}
      </p>
    )
  }
  if (distros.distros.length === 0) {
    return (
      <p className="kettu-sd__machines-note">
        <Trans
          t={t}
          i18nKey="hosts.add.wsl.list.empty"
          components={{ code: <code className="k-code" /> }}
        />
      </p>
    )
  }
  if (shown.length === 0) {
    return (
      <p className="kettu-sd__machines-note">
        {t('hosts.add.wsl.list.noMatch', { query: query.trim() })}
      </p>
    )
  }
  return (
    <ul aria-label={t('hosts.add.wsl.list.label')} className="kettu-sd__machines">
      {shown.map(row)}
    </ul>
  )
}

function DistroRow({
  distro,
  run,
  checked,
  onCheck,
  onRetry,
  onOpenHost,
}: {
  distro: WslDistro
  run: WslRun | undefined
  checked: boolean
  onCheck: (on: boolean) => void
  onRetry: () => void
  onOpenHost: (id: string) => void
}) {
  const { t } = useTranslation('settings')
  const checkId = useId()
  const unsupportedV1 = distro.version !== 2
  const addedId = run?.kind === 'added' ? run.host.id : (distro.hostId ?? null)
  const state = addedId !== null ? 'added' : unsupportedV1 ? 'disabled' : (run?.kind ?? 'idle')

  let mark: ReactNode
  if (state === 'added') mark = <Icon icon={Tick02Icon} size={14} />
  else if (state === 'working') mark = <LoadingDots decorative className="size-3" />
  else if (state === 'failed') mark = <Icon icon={Alert02Icon} size={14} />
  else if (state === 'waiting') mark = <span className="kettu-sd__step-ring" />
  else {
    mark = (
      <Checkbox
        id={checkId}
        checked={checked}
        disabled={unsupportedV1}
        aria-label={t('hosts.add.wsl.list.pick', { distro: distro.name })}
        onCheckedChange={(value) => onCheck(value === true)}
      />
    )
  }

  const stateLabel =
    distro.state === 'running'
      ? t('hosts.add.wsl.state.running')
      : distro.state === 'installing'
        ? t('hosts.add.wsl.state.installing')
        : t('hosts.add.wsl.state.stopped')

  const text = (
    <span className="ui-sg-label">
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <b className="k-name">{distro.name}</b>
        {distro.isDefault && <Pill tone="primary">{t('hosts.add.wsl.defaultBadge')}</Pill>}
        <Pill tone={unsupportedV1 ? 'warning' : 'neutral'}>WSL {distro.version}</Pill>
      </span>
      <small>
        {unsupportedV1 ? (
          <Trans
            t={t}
            i18nKey="hosts.add.wsl.errors.wsl1Inline"
            values={{ distro: distro.name }}
            components={{ code: <code className="k-code" /> }}
          />
        ) : (
          stateLabel
        )}
      </small>
      {state === 'waiting' && <small>{t('hosts.add.wsl.list.waiting')}</small>}
      {state === 'working' && run?.kind === 'working' && (
        <small aria-live="polite">{stepLabel(t, run.steps.at(-1))}</small>
      )}
      {run?.kind === 'added' && run.linked && (
        <small>{t('hosts.add.wsl.list.linkedExisting', { name: run.host.name })}</small>
      )}
    </span>
  )

  return (
    <li className="kettu-sd__machine" data-state={state === 'disabled' ? 'idle' : state}>
      <span className="kettu-sd__machine-line">
        <span aria-hidden={state !== 'idle' || undefined} className="kettu-sd__machine-mark">
          {mark}
        </span>
        {state === 'idle' ? (
          <label htmlFor={checkId} className="kettu-sd__machine-text">
            {text}
          </label>
        ) : (
          <span className="kettu-sd__machine-text">{text}</span>
        )}
        {addedId !== null && (
          <SetButton
            variant="ghost"
            aria-label={t('hosts.add.wsl.list.openHost', { distro: distro.name })}
            onClick={() => onOpenHost(addedId)}
          >
            {t('hosts.add.wsl.list.added')}
          </SetButton>
        )}
        {run?.kind === 'failed' && <SetButton onClick={onRetry}>{t('hosts.add.retry')}</SetButton>}
      </span>
      {run?.kind === 'failed' && (
        <div className="kettu-sd__machine-more">
          <WslFailure reason={run.reason} distro={distro.name} detail={run.detail} />
        </div>
      )}
    </li>
  )
}

function WslFailure({
  reason,
  distro,
  detail,
}: {
  reason: AddHostFailure
  distro: string
  detail: string | null
}) {
  const { t } = useTranslation('settings')
  const accountStatus = useAccountStore((s) => s.status)
  const devicesUrl =
    accountStatus?.state === 'signed-in' ? `${accountStatus.manageUrl}devices/` : null

  let message: ReactNode
  switch (reason) {
    case 'wsl_missing':
      message = (
        <Trans
          t={t}
          i18nKey="hosts.add.wsl.errors.missing"
          components={{ code: <code className="k-code" /> }}
        />
      )
      break
    case 'wsl_unsupported_version':
      message = (
        <Trans
          t={t}
          i18nKey="hosts.add.wsl.errors.wsl1Inline"
          values={{ distro }}
          components={{ code: <code className="k-code" /> }}
        />
      )
      break
    case 'wsl_uninitialized':
      message = t('hosts.add.wsl.errors.uninitialized', { distro })
      break
    case 'wsl_unsupported':
      message = t('hosts.add.wsl.errors.unsupported', { distro })
      break
    case 'wsl_install':
      message = t('hosts.add.wsl.errors.install', { distro })
      break
    case 'wsl_not_running':
      message = (
        <Trans
          t={t}
          i18nKey="hosts.add.wsl.errors.notRunning"
          values={{ distro }}
          components={{ code: <code className="k-code" /> }}
        />
      )
      break
    case 'device_limit':
      message = t('hosts.add.device_limit')
      break
    case 'other_account':
      message = t('hosts.add.other_account')
      break
    case 'update_client':
      message = t('hosts.add.update_client')
      break
    case 'update_host':
      message = t('hosts.add.update_host')
      break
    default:
      message = t('hosts.add.wsl.errors.failed', { distro })
  }

  return (
    <div role="alert" className="kettu-sd__stack">
      <p className="kettu-sd__error" data-selectable="">
        {message}
      </p>
      {reason === 'device_limit' && devicesUrl && (
        <div>
          <LinkButton href={devicesUrl} icon={<Icon icon={ArrowUpRight01Icon} size={14} />}>
            {t('account.devices.manage')}
          </LinkButton>
        </div>
      )}
      {detail && (
        <Collapsible>
          <CollapsibleTrigger className="kettu-sd__output-toggle">
            <Icon icon={ArrowDown01Icon} size={12} />
            {t('hosts.add.ssh.output')}
          </CollapsibleTrigger>
          <CollapsibleContent className={PANEL}>
            <div className="kettu-sd__output-body">
              <pre
                data-selectable=""
                aria-label={t('hosts.add.ssh.output')}
                className="kettu-sd__output"
              >
                {detail}
              </pre>
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  )
}
