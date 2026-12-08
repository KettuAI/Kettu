import { useMemo, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  ChartLineData01Icon,
  File01Icon,
  Key01Icon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { GatewayKeyInfo, GatewayStatus } from '@shared/gateway'
import {
  providerProtocols,
  type DiscoveredConfigProvider,
  type ModelProvider,
  type ProviderPreset,
} from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentTile } from '@renderer/components/agents/agent-mark'
import { exactCount, mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { setUsageFilters } from '@renderer/stores/usage'
import { openProviderSettings, openUsage } from '@renderer/stores/view'
import { ControlError, CopyAction, Pill, SetButton } from '../controls'
import { ItemLine, ItemRow, RowLine, RowText, Thing } from '../rows'
import {
  QUICK_PRESET_IDS,
  enabledModelsCount,
  formatCurrencyAmount,
  formatNameList,
  presetDisplayName,
} from './helpers'
import { ProviderMark } from './provider-mark'

const FALLBACK_QUICK_ITEMS: readonly { id: string; name: string }[] = [
  { id: 'deepseek', name: 'DeepSeek' },
  { id: 'kimi', name: 'Kimi' },
  { id: 'zhipu', name: 'Zhipu GLM' },
  { id: 'minimax', name: 'MiniMax' },
  { id: 'bailian', name: 'Alibaba Bailian' },
  { id: 'openrouter', name: 'OpenRouter' },
]

function gatewayPillTone(state: GatewayStatus['state']): 'success' | 'warning' | 'neutral' {
  if (state === 'running') return 'success'
  if (state === 'error' || state === 'stopped') return 'warning'
  return 'neutral'
}

function gatewayStatusText(
  state: GatewayStatus['state'],
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): string {
  if (state === 'running') return t('providers.gateway.statusRunning')
  if (state === 'starting') return t('providers.gateway.statusStarting')
  if (state === 'stopped') return t('providers.gateway.statusStopped')
  return t('providers.gateway.statusError')
}

export function GatewayRow({
  gateway,
  todayRequests,
  todayErrors,
  onRetry,
}: {
  gateway: GatewayStatus
  todayRequests: number
  todayErrors: number
  onRetry: () => Promise<GatewayStatus>
}) {
  const { t } = useTranslation('settings')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const displayAddress = gateway.url
    ? gateway.url.replace(/^https?:\/\//, '')
    : gateway.port !== null
      ? `${gateway.host}:${gateway.port}`
      : null
  const copyUrl =
    gateway.url ?? (gateway.port !== null ? `http://${gateway.host}:${gateway.port}` : null)
  const stoppedOrError = gateway.state === 'stopped' || gateway.state === 'error'

  const detailLine = (() => {
    if (stoppedOrError) {
      if (gateway.error) return gateway.error
      if (gateway.restarts > 0) {
        return t('providers.gateway.stoppedDetail', { restarts: gateway.restarts })
      }
      return t('providers.gateway.notRunning')
    }
    const parts: ReactNode[] = []
    if (displayAddress) {
      parts.push(
        <span key="addr" className="k-mono" data-selectable="">
          {displayAddress}
        </span>,
      )
    }
    parts.push(
      t('providers.gateway.statsSummary', {
        count: todayRequests,
        requests: exactCount(todayRequests),
      }),
    )
    if (todayErrors > 0) {
      parts.push(t('providers.gateway.statsErrors', { count: todayErrors }))
    }
    return parts.map((part, idx) => (
      <span key={idx}>
        {idx > 0 && ' · '}
        {part}
      </span>
    ))
  })()

  const retry = async () => {
    setBusy(true)
    setError(null)
    try {
      await onRetry()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <RowLine
      text={
        <RowText
          name={
            <span className="kp-gateway-label">
              <span>{t('providers.gateway.title')}</span>
              <Pill tone={gatewayPillTone(gateway.state)}>
                {gatewayStatusText(gateway.state, t)}
              </Pill>
            </span>
          }
          description={detailLine}
        />
      }
    >
      <ControlError error={error} />
      {copyUrl && <CopyAction text={copyUrl} label={t('providers.gateway.copyAddress')} />}
      {stoppedOrError ? (
        <SetButton
          loading={busy}
          icon={<Icon icon={RefreshIcon} size={14} />}
          onClick={() => void retry()}
        >
          {t('providers.gateway.retry')}
        </SetButton>
      ) : (
        <SetButton
          variant="ghost"
          icon={<Icon icon={ChartLineData01Icon} size={14} />}
          onClick={() => {
            setUsageFilters({ view: 'gateway', provider: 'all', gatewaySource: 'all' })
            openUsage()
          }}
        >
          {t('providers.gateway.viewStats')}
        </SetButton>
      )}
    </RowLine>
  )
}

export function GatewayKeyRow({
  item,
  providers,
  onEdit,
  onRevoke,
}: {
  item: GatewayKeyInfo
  providers: readonly ModelProvider[]
  onEdit: (key: GatewayKeyInfo) => void
  onRevoke: (key: GatewayKeyInfo) => void
}) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const now = useNow()

  const isTerminalManaged = item.managedForAgentId !== null
  const terminalAgentName = item.managedForAgentId
    ? agentName(item.managedForAgentId, hostId)
    : null

  const sourceLabel = isTerminalManaged
    ? t('providers.keys.sourceTerminal')
    : item.origin === 'self_filled'
      ? t('providers.keys.sourceSelf')
      : t('providers.keys.sourceGenerated')

  const scopeLabel =
    item.providers === null
      ? t('providers.keys.scopeAll')
      : t('providers.keys.scopeSome', {
          providers: formatNameList(
            item.providers.map((id) => providers.find((p) => p.id === id)?.name ?? id),
          ),
        })

  const capLabel = item.monthlyCap
    ? t('providers.keys.capOnly', {
        cap: formatCurrencyAmount(item.monthlyCap.amount, item.monthlyCap.currency),
      })
    : null

  const usedLabel = item.lastUsedAt
    ? t('providers.keys.lastUsed', { ago: mediumAgo(item.lastUsedAt, now) })
    : t('providers.keys.neverUsed')

  const metaParts = [sourceLabel, scopeLabel, capLabel, usedLabel].filter(Boolean)
  const isExpired = item.expiresAt !== null && item.expiresAt <= now
  if (isExpired) metaParts.push(t('providers.keys.expired'))
  else if (item.blocked) metaParts.push(item.blockedReason ?? t('providers.keys.blocked'))

  const baseLine = metaParts.join(' · ')
  const fullLine =
    isTerminalManaged && terminalAgentName
      ? `${baseLine} · ${t('providers.keys.terminalRevokeNote', { agent: terminalAgentName })}`
      : baseLine

  return (
    <div className="ui-sg-row k-item">
      <Thing
        mark={
          item.managedForAgentId ? (
            <AgentTile agent={item.managedForAgentId} size={32} />
          ) : (
            <span
              aria-hidden
              className="relative grid shrink-0 place-items-center text-primary"
              style={{ width: 32, height: 32 }}
            >
              <Icon icon={Key01Icon} size={18} />
            </span>
          )
        }
        name={<span className="k-name">{item.name}</span>}
      >
        <ItemLine wrap={isTerminalManaged}>{fullLine}</ItemLine>
      </Thing>
      <span className="k-end">
        {isTerminalManaged ? (
          <SetButton variant="ghost" onClick={() => onRevoke(item)}>
            {t('providers.keys.revoke')}
          </SetButton>
        ) : (
          <SetButton variant="ghost" onClick={() => onEdit(item)}>
            {t('providers.keys.edit')}
          </SetButton>
        )}
      </span>
    </div>
  )
}

export function ProviderListRow({
  provider,
  usedByAgents = [],
  hasKeys = false,
}: {
  provider: ModelProvider
  usedByAgents?: readonly AgentId[]
  hasKeys?: boolean
}) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()

  const metaParts: string[] = []
  if (provider.kind === 'custom' && !provider.isLocal) {
    metaParts.push(t('providers.list.customTag'))
  }
  const protos = providerProtocols(provider).map((p) =>
    p === 'anthropic'
      ? t('providers.protocols.anthropic')
      : p === 'chat'
        ? t('providers.protocols.chat')
        : t('providers.protocols.responses'),
  )
  metaParts.push(...protos)

  const enabledCount = enabledModelsCount(provider.models)
  metaParts.push(t('providers.list.modelCount', { count: enabledCount }))

  if (usedByAgents.length > 0) {
    metaParts.push(
      t('providers.list.usedBy', {
        agents: formatNameList(usedByAgents.map((id) => agentName(id, hostId))),
      }),
    )
  } else if (hasKeys) {
    metaParts.push(t('providers.list.keysOnly'))
  } else {
    metaParts.push(t('providers.list.notConnected'))
  }

  if (provider.isLocal && provider.status.state === 'unreachable') {
    metaParts.push(t('providers.list.localStopped'))
  }

  const balanceText =
    !provider.isLocal && provider.balance && provider.balance.total !== null
      ? formatCurrencyAmount(provider.balance.total, provider.balance.currency)
      : null

  return (
    <ItemRow
      item={provider.id}
      label={provider.name}
      tile={
        <ProviderMark
          id={provider.icon || provider.presetId || provider.id}
          isLocal={provider.isLocal}
          size={24}
          boxSize={32}
        />
      }
      name={
        <span className="k-name">
          {provider.name}
          {provider.isLocal && <Pill>{t('providers.badges.localGateway')}</Pill>}
        </span>
      }
      right={
        balanceText ? (
          <span className="kp-balance k-num">{balanceText}</span>
        ) : (
          <span className="kp-balance k-num k-muted">{t('providers.list.noBalance')}</span>
        )
      }
      onOpen={() => openProviderSettings(provider.id)}
    >
      <ItemLine>{metaParts.join(' · ')}</ItemLine>
    </ItemRow>
  )
}

export function DiscoveredProviderRow({
  entry,
  onImport,
}: {
  entry: DiscoveredConfigProvider
  onImport: (entry: DiscoveredConfigProvider) => void
}) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const uniqueAgentIds = useMemo(() => {
    const ids = entry.sources?.map((s) => s.agentId) ?? [entry.agentId]
    return [...new Set(ids)]
  }, [entry.agentId, entry.sources])
  const ownerName = formatNameList(uniqueAgentIds.map((id) => agentName(id, hostId)))
  const titleName =
    entry.matchedProviderName ?? entry.matchedPresetName ?? entry.configKey ?? entry.hostLabel
  const detailParts: string[] = []
  if (entry.sources && entry.sources.length > 1) {
    const files = [...new Set(entry.sources.map((s) => s.sourceFileName))]
    detailParts.push(formatNameList(files))
  } else {
    detailParts.push(
      t('providers.discovered.fieldInFile', {
        path: entry.sourceFileName,
        field: entry.endpointField,
      }),
    )
  }
  detailParts.push(entry.hostLabel)
  if (entry.isLocalGateway) {
    detailParts.push(t('providers.discovered.localRecognized'))
  } else if (entry.matchedPresetName) {
    detailParts.push(t('providers.discovered.recognized', { preset: entry.matchedPresetName }))
  }
  return (
    <div className="ui-sg-row kp-found">
      <Icon icon={File01Icon} size={16} />
      <span className="ui-sg-label">
        <b>
          {ownerName} · {titleName}
        </b>
        <small>{detailParts.join(' · ')}</small>
      </span>
      <span className="ui-sg-control">
        <SetButton onClick={() => onImport(entry)}>{t('providers.discovered.import')}</SetButton>
      </span>
    </div>
  )
}

export function EmptyProvidersCard({
  presets,
  onPickPreset,
  onPickCustom,
}: {
  presets: readonly ProviderPreset[]
  onPickPreset: (preset: ProviderPreset) => void
  onPickCustom: () => void
}) {
  const { t } = useTranslation('settings')

  const quickPresets = useMemo(() => {
    const labelOf = (item: { id: string; name: string }) =>
      item.id === 'kimi'
        ? 'Kimi'
        : presetDisplayName(item, (k) => t(k as 'providers.presetNames.zhipu'))
    const resolved: { id: string; name: string; icon: string; preset: ProviderPreset | null }[] = []
    for (const id of QUICK_PRESET_IDS) {
      const found = presets.find((p) => p.id === id)
      if (found) {
        resolved.push({
          id: found.id,
          name: labelOf(found),
          icon: found.icon,
          preset: found,
        })
      }
    }
    if (resolved.length > 0) return resolved
    return FALLBACK_QUICK_ITEMS.map((item) => ({
      ...item,
      name: labelOf(item),
      icon: item.id,
      preset: null,
    }))
  }, [presets, t])

  return (
    <div className="kp-empty">
      <p className="ui-ss-empty">{t('providers.list.empty')}</p>
      <div className="kp-quick">
        {quickPresets.map((item) => (
          <button
            key={item.id}
            type="button"
            className="kp-quick__item"
            onClick={() => (item.preset ? onPickPreset(item.preset) : onPickCustom())}
          >
            <ProviderMark id={item.icon} size={20} boxSize={28} />
            <span>{item.name}</span>
          </button>
        ))}
        <button
          type="button"
          className="kp-quick__item kp-quick__item--more"
          onClick={onPickCustom}
        >
          <span
            aria-hidden
            className="relative grid shrink-0 place-items-center text-primary"
            style={{ width: 28, height: 28 }}
          >
            <Icon icon={Add01Icon} size={16} />
          </span>
          <span>{t('providers.list.quickCustom')}</span>
        </button>
      </div>
    </div>
  )
}
