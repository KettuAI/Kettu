// 设置 › 模型服务商列表行、配置发现行与空状态快速添加卡片（无本地网关行）。

import { useMemo } from 'react'
import { Add01Icon, File01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  providerProtocols,
  type DiscoveredConfigProvider,
  type ModelProvider,
  type ProviderPreset,
} from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { openProviderSettings } from '@renderer/stores/view'
import { Pill, SetButton } from '../controls'
import { ItemLine, ItemRow } from '../rows'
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

export function ProviderListRow({
  provider,
  usedByAgents = [],
}: {
  provider: ModelProvider
  usedByAgents?: readonly AgentId[]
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
          {provider.isLocal && <Pill>{t('providers.badges.localProxy')}</Pill>}
        </span>
      }
      right={
        balanceText ? (
          <span className="kmp-balance k-num">{balanceText}</span>
        ) : (
          <span className="kmp-balance k-num k-muted">{t('providers.list.noBalance')}</span>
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
  const ownerName = agentName(entry.agentId, hostId)
  const titleName = entry.matchedProviderName ?? entry.matchedPresetName ?? entry.hostLabel
  const detailParts: string[] = [
    t('providers.discovered.fieldInFile', {
      path: entry.sourceFileName,
      field: entry.endpointField,
    }),
    entry.hostLabel,
  ]
  if (entry.isLocal) {
    detailParts.push(t('providers.discovered.localRecognized'))
  } else if (entry.matchedPresetName) {
    detailParts.push(t('providers.discovered.recognized', { preset: entry.matchedPresetName }))
  }
  return (
    <div className="ui-sg-row kmp-found">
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
    const items: { id: string; label: string; preset: ProviderPreset | null }[] = []
    for (const id of QUICK_PRESET_IDS) {
      const found = presets.find((p) => p.id === id)
      if (found) {
        items.push({ id: found.id, label: labelOf(found), preset: found })
      }
    }
    if (items.length === 0) {
      for (const fallback of FALLBACK_QUICK_ITEMS) {
        items.push({ id: fallback.id, label: labelOf(fallback), preset: null })
      }
    }
    return items
  }, [presets, t])

  return (
    <div className="kmp-empty">
      <div className="ui-ss-empty">
        <b>{t('providers.empty.title')}</b>
        <p>{t('providers.empty.description')}</p>
      </div>
      <div className="kmp-quick">
        {quickPresets.map((item) => (
          <button
            key={item.id}
            type="button"
            className="kmp-quick__item"
            onClick={() => (item.preset ? onPickPreset(item.preset) : onPickCustom())}
          >
            <ProviderMark id={item.preset?.icon || item.id} size={20} boxSize={24} />
            <span className="truncate">{item.label}</span>
          </button>
        ))}
        <button
          type="button"
          className="kmp-quick__item kmp-quick__item--more"
          onClick={onPickCustom}
        >
          <span
            aria-hidden
            className="grid shrink-0 place-items-center"
            style={{ width: 24, height: 24 }}
          >
            <Icon icon={Add01Icon} size={16} />
          </span>
          <span className="truncate">{t('providers.empty.more')}</span>
        </button>
      </div>
    </div>
  )
}
