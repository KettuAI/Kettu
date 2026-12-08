// 设置 › 模型服务商分区：仅包含静态模型服务商库与配置文件只读发现导入（不含本地网关）。

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Add01Icon, CloudServerIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { DiscoveredConfigProvider } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { useHostContext } from '@renderer/lib/host-features'
import { agentName } from '@renderer/stores/agents'
import { reloadAgentProviderConfig, useHostModelProviders } from '@renderer/stores/agent-providers'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  loadHostProviders,
  useHostProviders,
  useProvidersActions,
} from '@renderer/stores/providers'
import { openProviderSettings, useViewStore } from '@renderer/stores/view'
import { ImportConfigProviderDialog } from '../agent-model-providers'
import { ControlError, SetButton } from '../controls'
import type { GroupDef, RowDef, SectionDef } from '../model'
import { PendingCard } from '../rows'
import { AddProviderDialog, type AddProviderStart } from './add-provider-dialog'
import { hostOfEndpoints } from './helpers'
import { ProviderDetailPage } from './provider-detail-page'
import { DiscoveredProviderRow, EmptyProvidersCard, ProviderListRow } from './providers-rows'
import './providers.css'

function group(id: string, label: string, extra?: Omit<GroupDef, 'id' | 'label'>): GroupDef {
  return { id, label, ...extra }
}

export function useProvidersSection(): SectionDef {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const { hostId, request } = useHostScope()
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'providers')
  const state = useHostProviders(hostId)
  const actions = useProvidersActions()
  const { configs: agentConfigs } = useHostModelProviders(hostId)
  const [discovered, setDiscovered] = useState<DiscoveredConfigProvider[]>([])
  const [importing, setImporting] = useState<DiscoveredConfigProvider | null>(null)

  const refreshDiscovered = useCallback(async () => {
    try {
      const found = await request('providers.discover', undefined)
      setDiscovered(found)
    } catch {
      setDiscovered([])
    }
  }, [request])

  useEffect(() => {
    if (!active) return
    let alive = true
    void loadHostProviders({ hostId, request })
    void request('providers.discover', undefined)
      .then((found) => {
        if (alive) setDiscovered(found)
      })
      .catch(() => {
        if (alive) setDiscovered([])
      })
    return () => {
      alive = false
    }
  }, [active, hostId, request])

  const agentsByProvider = useMemo(() => {
    const map = new Map<string, AgentId[]>()
    for (const [rawAgentId, cfg] of Object.entries(agentConfigs)) {
      if (!cfg) continue
      const agentId = rawAgentId as AgentId
      for (const binding of cfg.bindings) {
        const list = map.get(binding.providerId) ?? []
        if (!list.includes(agentId)) list.push(agentId)
        map.set(binding.providerId, list)
      }
    }
    return map
  }, [agentConfigs])

  const [addState, setAddState] = useState<{ open: boolean; start: AddProviderStart }>({
    open: false,
    start: { kind: 'pick' },
  })

  const presets = state.presets?.presets ?? []

  const openAdd = (start: AddProviderStart = { kind: 'pick' }) => {
    setAddState({ open: true, start })
  }

  const base: Pick<SectionDef, 'id' | 'title' | 'description' | 'icon' | 'itemPage'> = {
    id: 'providers',
    title: t('sections.providers'),
    description: t('pages.providers', onHost),
    icon: CloudServerIcon,
    itemPage: (item: string) => <ProviderDetailPage providerId={item} />,
  }

  const dialogs = (
    <>
      <AddProviderDialog
        open={addState.open}
        start={addState.start}
        presets={presets}
        onOpenChange={(next) => setAddState((prev) => ({ ...prev, open: next }))}
        onTest={actions.test}
        onCreate={async (input) => {
          const added = await actions.createProvider(input)
          toast(t('providers.toast.providerAdded'))
          return added
        }}
      />

      {importing && (
        <ImportConfigProviderDialog
          open
          onOpenChange={(open) => {
            if (!open) setImporting(null)
          }}
          agentName={agentName(importing.agentId, hostId)}
          entry={importing}
          onImported={() => {
            const importedAgentId = importing.agentId
            setImporting(null)
            toast(t('providers.toast.providerAdded'))
            void actions.refresh()
            void reloadAgentProviderConfig(hostId, importedAgentId)
            void refreshDiscovered()
          }}
        />
      )}
    </>
  )

  if (!state.loaded && state.loading) {
    return {
      ...base,
      rows: [
        { id: 'providers-list', setting: 'providers.list', searchOnly: true, render: () => null },
      ],
      footer: (
        <>
          <PendingCard label={t('sections.providers')} />
          {dialogs}
        </>
      ),
    }
  }

  const rows: RowDef[] = []

  const listGroup = group('providers-list', t('providers.list.group', onHost), {
    count: state.providers.length > 0 ? state.providers.length : undefined,
    actions: (
      <SetButton
        variant="primary"
        icon={<Icon icon={Add01Icon} size={14} />}
        onClick={() => openAdd({ kind: 'pick' })}
      >
        {t('providers.list.addProvider')}
      </SetButton>
    ),
  })

  if (state.providers.length === 0) {
    rows.push({
      id: 'providers-list',
      setting: 'providers.list',
      group: listGroup,
      layout: 'custom',
      render: () => (
        <EmptyProvidersCard
          presets={presets}
          onPickPreset={(preset) => openAdd({ kind: 'preset', preset })}
          onPickCustom={() => openAdd({ kind: 'custom' })}
        />
      ),
    })
  } else {
    for (const provider of state.providers) {
      const usedByAgents = agentsByProvider.get(provider.id) ?? []
      rows.push({
        id: `provider:${provider.id}`,
        setting: 'providers.list',
        item: { name: provider.name, description: hostOfEndpoints(provider.endpoints) },
        group: listGroup,
        layout: 'custom',
        open: () => openProviderSettings(provider.id),
        render: () => <ProviderListRow provider={provider} usedByAgents={usedByAgents} />,
      })
    }
  }

  if (discovered.length > 0) {
    const discoveredGroup = group('providers-discovered', t('providers.discovered.group'), {
      count: discovered.length,
      description: t('providers.discovered.description'),
    })
    for (const entry of discovered) {
      rows.push({
        id: `discovered:${entry.id}`,
        setting: 'providers.discovered',
        group: discoveredGroup,
        layout: 'custom',
        render: () => <DiscoveredProviderRow entry={entry} onImport={setImporting} />,
      })
    }
  }

  return {
    ...base,
    rows,
    footer: (
      <>
        <ControlError error={state.error} wrap />
        {dialogs}
      </>
    ),
  }
}
