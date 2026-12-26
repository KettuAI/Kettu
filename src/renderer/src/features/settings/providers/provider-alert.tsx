// Shared provider error alert (k-alert[data-tone="red"]) and 3-protocol connection test table.

import { useState } from 'react'
import {
  Alert02Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  Exchange01Icon,
  InformationCircleIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { resolveConvertedProtocolProbe } from '@shared/agent-providers'
import {
  PROVIDER_PROTOCOLS,
  providerKeyAddresses,
  type ProviderEndpoints,
  type ProviderErrorKind,
  type ProviderProtocol,
  type ProviderProtocolTestResult,
} from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { openSettingsRow } from '@renderer/stores/view'
import { SetButton } from '../controls'
import {
  consoleInText,
  extractReadableServerError,
  openExternalUrl,
  protocolBrandId,
  protocolPathHint,
  protocolShortName,
  shortEndpointUrl,
} from './helpers'

/** Info-circle tooltip placed beside a preset's API host to explain dedicated API domains. */
export function EndpointHintTooltip({ hint }: { hint: string }) {
  const [open, setOpen] = useState(false)
  return (
    <Tooltip
      open={open}
      onOpenChange={(next, details) => {
        if (details.reason === 'trigger-press') return
        setOpen(next)
      }}
    >
      <TooltipTrigger
        delay={150}
        render={
          <button
            type="button"
            className="kmp-endpoint-hint"
            aria-label={hint}
            onClick={(e) => {
              e.stopPropagation()
              setOpen(true)
            }}
          />
        }
      >
        <Icon icon={InformationCircleIcon} size={13} />
      </TooltipTrigger>
      <TooltipContent side="bottom" align="start" className="kmp-endpoint-hint__tip">
        {hint}
      </TooltipContent>
    </Tooltip>
  )
}

/** Shown while the saved key was entered for another address and waits for the user. */
export function UnconfirmedKeyAlert({
  endpoints,
  onConfirm,
  onReplace,
}: {
  endpoints: ProviderEndpoints
  onConfirm: () => Promise<void>
  onReplace: () => void
}) {
  const { t } = useTranslation('settings')
  const [busy, setBusy] = useState(false)
  return (
    <div className="k-alert kmp-alert" data-tone="amber" role="status">
      <Icon icon={Alert02Icon} size={18} />
      <span className="k-alert__body">
        <b>{t('providers.detail.unconfirmedKey.title')}</b>
        <small>{t('providers.detail.unconfirmedKey.detail')}</small>
        {providerKeyAddresses(endpoints).map((address) => (
          <small key={address} className="kmp-alert__raw k-mono">
            {address}
          </small>
        ))}
      </span>
      <span className="kmp-alert__act">
        <SetButton
          size="sm"
          loading={busy}
          onClick={() => {
            setBusy(true)
            void onConfirm().finally(() => setBusy(false))
          }}
        >
          {t('providers.detail.unconfirmedKey.confirm')}
        </SetButton>
        <SetButton size="sm" variant="ghost" onClick={onReplace}>
          {t('providers.list.actionChangeKey')}
        </SetButton>
      </span>
    </div>
  )
}

export interface ProviderErrorAlertProps {
  errorKind: ProviderErrorKind
  httpStatus?: number | null
  rawMessage?: string | null
  providerName: string
  consoleName?: string | null
  consoleUrl?: string | null
  dashboardUrl?: string | null
  isLocal?: boolean
  onRetry?: () => void
  onEditAddress?: () => void
  onChangeKey?: () => void
  retrying?: boolean
  /** While adding: one without money left can be added all the same. */
  adding?: boolean
}

export function ProviderErrorAlert({
  errorKind,
  httpStatus,
  rawMessage,
  providerName,
  consoleName,
  consoleUrl,
  dashboardUrl,
  onRetry,
  onEditAddress,
  onChangeKey,
  retrying = false,
  adding = false,
}: ProviderErrorAlertProps) {
  const { t } = useTranslation('settings')
  const consoleLabel = consoleName || providerName

  const { title, detail } = (() => {
    switch (errorKind) {
      case 'auth_invalid':
        return {
          title: t('providers.errors.authInvalidTitle'),
          detail: t('providers.errors.authInvalidDetail', { console: consoleInText(consoleLabel) }),
        }
      case 'auth_forbidden':
        return {
          title: t('providers.errors.authForbiddenTitle'),
          detail: t('providers.errors.authForbiddenDetail', {
            console: consoleInText(consoleLabel),
          }),
        }
      case 'region_blocked':
        return {
          title: t('providers.errors.regionBlockedTitle'),
          detail: t('providers.errors.regionBlockedDetail', {
            status: httpStatus ?? 403,
            name: consoleInText(providerName),
          }),
        }
      case 'insufficient_balance':
        return {
          title: t('providers.errors.insufficientBalanceTitle'),
          detail: adding
            ? t('providers.add.outOfBalanceDetail')
            : t('providers.errors.insufficientBalanceDetail'),
        }
      case 'rate_limited':
        return {
          title: t('providers.errors.rateLimitedTitle'),
          detail: t('providers.errors.rateLimitedDetail'),
        }
      case 'invalid_address':
        return {
          title: t('providers.errors.invalidAddressTitle'),
          detail: t('providers.errors.invalidAddressDetail', {
            status: httpStatus ?? 404,
          }),
        }
      case 'timeout':
        return {
          title: t('providers.errors.timeoutTitle'),
          detail: t('providers.errors.timeoutDetail'),
        }
      case 'not_running':
        return {
          title: t('providers.errors.notRunningTitle', { name: providerName }),
          detail: t('providers.errors.notRunningDetail', { name: providerName }),
        }
      default:
        return {
          title: t('providers.errors.genericTitle'),
          detail: rawMessage || t('providers.errors.genericDetail', { status: httpStatus ?? '' }),
        }
    }
  })()

  const serverDetail =
    errorKind === 'auth_forbidden' || errorKind === 'region_blocked'
      ? extractReadableServerError(rawMessage)
      : null

  const consoleHref = consoleUrl || dashboardUrl || null
  const topUpHref = dashboardUrl || consoleUrl || null

  return (
    <div
      className="k-alert kmp-alert"
      data-tone={adding && errorKind === 'insufficient_balance' ? 'amber' : 'red'}
      role="alert"
    >
      <Icon icon={Alert02Icon} size={18} />
      <span className="k-alert__body">
        <b>{title}</b>
        <small>{detail}</small>
        {serverDetail && (
          <small className="kmp-alert__raw k-mono" title={rawMessage ?? undefined}>
            {serverDetail}
          </small>
        )}
      </span>
      <span className="kmp-alert__act">
        {onRetry && (
          <SetButton size="sm" loading={retrying} onClick={onRetry}>
            {t('providers.errors.actionRetry')}
          </SetButton>
        )}
        {onChangeKey && (errorKind === 'auth_invalid' || errorKind === 'auth_forbidden') && (
          <SetButton size="sm" variant="ghost" onClick={onChangeKey}>
            {t('providers.list.actionChangeKey')}
          </SetButton>
        )}
        {(errorKind === 'auth_invalid' || errorKind === 'auth_forbidden') && consoleHref && (
          <SetButton
            size="sm"
            variant="ghost"
            icon={<Icon icon={ArrowUpRight01Icon} size={13} />}
            onClick={() => openExternalUrl(consoleHref)}
          >
            {t('providers.errors.actionOpenConsole')}
          </SetButton>
        )}
        {errorKind === 'insufficient_balance' && topUpHref && (
          <SetButton
            size="sm"
            variant="ghost"
            icon={<Icon icon={ArrowUpRight01Icon} size={13} />}
            onClick={() => openExternalUrl(topUpHref)}
          >
            {t('providers.errors.actionTopUp')}
          </SetButton>
        )}
        {(errorKind === 'invalid_address' ||
          errorKind === 'not_running' ||
          errorKind === 'timeout') &&
          onEditAddress && (
            <SetButton size="sm" variant="ghost" onClick={onEditAddress}>
              {t('providers.errors.actionEditAddress')}
            </SetButton>
          )}
        {(errorKind === 'timeout' || errorKind === 'region_blocked') && (
          <SetButton
            size="sm"
            variant="ghost"
            onClick={() => openSettingsRow('advanced', null, 'proxy')}
          >
            {t('providers.errors.actionProxySettings')}
          </SetButton>
        )}
      </span>
    </div>
  )
}

export interface ConvertedProtocolStatusProps {
  upstream: ProviderProtocol
  latencyMs: number | null
  nativeResult?: ProviderProtocolTestResult | null
  nativeEndpointLabel?: string | null
}

/** Shared "Converted + ✓ latency" status badge when a protocol falls back through another working upstream. */
export function ConvertedProtocolStatus({
  upstream,
  latencyMs,
  nativeResult,
  nativeEndpointLabel,
}: ConvertedProtocolStatusProps) {
  const { t } = useTranslation('settings')
  const upstreamName = protocolShortName(upstream)
  const endpoint = nativeEndpointLabel && nativeEndpointLabel !== '—' ? nativeEndpointLabel : null

  const tooltip = (() => {
    if (nativeResult?.status === 'error' && endpoint) {
      const readable = extractReadableServerError(nativeResult.error)
      const reason =
        nativeResult.httpStatus && readable
          ? `HTTP ${nativeResult.httpStatus} · ${readable}`
          : nativeResult.httpStatus
            ? `HTTP ${nativeResult.httpStatus}`
            : nativeResult.errorKind === 'timeout'
              ? t('providers.test.timeoutShort')
              : nativeResult.errorKind === 'not_running'
                ? t('providers.test.notRunningShort')
                : readable || t('providers.test.failedShort')
      return t('providers.test.convertedTooltipError', {
        endpoint,
        reason,
        upstream: upstreamName,
      })
    }
    if (nativeResult?.status === 'unsupported' && endpoint && nativeResult.httpStatus) {
      return t('providers.test.convertedTooltipUnsupportedStatus', {
        endpoint,
        status: nativeResult.httpStatus,
        upstream: upstreamName,
      })
    }
    return t('providers.test.convertedTooltipNoEndpoint', { upstream: upstreamName })
  })()

  return (
    <span className="kmp-conv-ok" title={tooltip}>
      <span className="kmp-via">
        <Icon icon={Exchange01Icon} size={11} />
        {t('agents.modelProviders.convertedBadge')}
      </span>
      <span className="kmp-res kmp-res--ms" data-s="ok">
        <Icon icon={Tick02Icon} size={12} />
        {latencyMs !== null ? `${latencyMs} ms` : t('providers.test.okShort')}
      </span>
    </span>
  )
}

export interface ProtocolTestTableProps {
  endpoints?: ProviderEndpoints
  results?: Partial<Record<ProviderProtocol, ProviderProtocolTestResult>> | null
  testing?: boolean
  /** When true, show relative protocol paths (`/v1/messages`, etc.) for single-address custom mode. */
  customSingleAddress?: boolean
}

export function ProtocolTestTable({
  endpoints,
  results,
  testing = false,
  customSingleAddress = false,
}: ProtocolTestTableProps) {
  const { t } = useTranslation('settings')

  // A single address is probed for the Anthropic and OpenAI protocols only.
  const protocols = customSingleAddress
    ? PROVIDER_PROTOCOLS.filter((proto) => proto !== 'gemini')
    : PROVIDER_PROTOCOLS

  return (
    <div className="kmp-eps">
      {protocols.map((proto) => {
        const res = results?.[proto]
        const rawUrl = res?.url ?? endpoints?.[proto] ?? null
        const nativeUrlDisplay = customSingleAddress
          ? protocolPathHint(proto)
          : shortEndpointUrl(rawUrl)
        const converted = testing ? null : resolveConvertedProtocolProbe(proto, results)
        const urlDisplay = converted
          ? t('providers.test.viaProtocol', { protocol: protocolShortName(converted.upstream) })
          : nativeUrlDisplay

        let statusNode: React.ReactNode
        if (testing) {
          if (!customSingleAddress && !rawUrl) {
            statusNode = (
              <span className="kmp-res" data-s="idle">
                {t('providers.test.notOfferedConverted')}
              </span>
            )
          } else {
            statusNode = (
              <span className="kmp-res" data-s="testing">
                <Spinner aria-hidden className="size-3" />
              </span>
            )
          }
        } else if (res?.status === 'ok') {
          statusNode = (
            <span className="kmp-res kmp-res--ms" data-s="ok">
              <Icon icon={Tick02Icon} size={12} />
              {res.latencyMs !== null ? `${res.latencyMs} ms` : t('providers.test.okShort')}
            </span>
          )
        } else if (converted) {
          statusNode = (
            <ConvertedProtocolStatus
              upstream={converted.upstream}
              latencyMs={converted.latencyMs}
              nativeResult={res}
              nativeEndpointLabel={nativeUrlDisplay}
            />
          )
        } else if (!customSingleAddress && !rawUrl && (!res || res.status === 'unsupported')) {
          statusNode = (
            <span className="kmp-res" data-s="idle">
              {t('providers.test.notOfferedConverted')}
            </span>
          )
        } else if (!res) {
          statusNode = (
            <span className="kmp-res" data-s="idle">
              {t('providers.test.untested')}
            </span>
          )
        } else if (res.status === 'skipped') {
          statusNode = (
            <span className="kmp-res" data-s="idle">
              {t('providers.test.skipped')}
            </span>
          )
        } else if (res.status === 'unsupported') {
          statusNode = (
            <span className="kmp-res" data-s="idle">
              {t('providers.test.notOfferedConverted')}
            </span>
          )
        } else {
          const errLabel = res.httpStatus
            ? String(res.httpStatus)
            : res.errorKind === 'timeout'
              ? t('providers.test.timeoutShort')
              : res.errorKind === 'not_running'
                ? t('providers.test.notRunningShort')
                : t('providers.test.failedShort')
          statusNode = (
            <span className="kmp-res" data-s="err" title={res.error ?? undefined}>
              <Icon icon={Cancel01Icon} size={12} />
              {errLabel}
            </span>
          )
        }

        return (
          <div key={proto} className="kmp-ep">
            <span className="kmp-ep__p">
              <ProviderMark id={protocolBrandId(proto)} size={14} boxSize={16} />
              {protocolShortName(proto)}
            </span>
            <span className={converted ? 'kmp-ep__u kmp-ep__u--via' : 'kmp-ep__u k-mono'}>
              {urlDisplay}
            </span>
            {statusNode}
          </div>
        )
      })}
    </div>
  )
}
