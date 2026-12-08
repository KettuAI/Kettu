import { useCallback, useEffect, useMemo, useState } from 'react'
import { Add01Icon, CloudServerIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  GATEWAY_DEFAULT_HOST,
  GATEWAY_DEFAULT_PORT,
  type GatewayKeyCreateResult,
  type GatewayKeyInfo,
  type GatewayStatus,
} from '@shared/gateway'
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
import { PendingCard, RowLine, RowText } from '../rows'
import { AddProviderDialog, type AddProviderStart } from './add-provider-dialog'
import {
  GatewayKeyCreatedDialog,
  GatewayKeyFormDialog,
  RevokeKeyConfirmDialog,
} from './gateway-key-dialogs'
import { hostOfEndpoints } from './helpers'
import { ProviderDetailPage } from './provider-detail-page'
import {
  DiscoveredProviderRow,
  EmptyProvidersCard,
  GatewayKeyRow,
  GatewayRow,
  ProviderListRow,
} from './providers-rows'
import './providers.css'

function group(id: string, label: string, extra?: Omit<GroupDef, 'id' | 'label'>): GroupDef {
  return { id, label, ...extra }
}

const DEFAULT_GATEWAY_STATUS: GatewayStatus = {
  state: 'stopped',
  host: GATEWAY_DEFAULT_HOST,
  port: null,
  url: null,
  version: null,
  restarts: 0,
  errorCode: null,
  error: null,
  startedAt: null,
  inFlight: 0,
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
  const [keyFormState, setKeyFormState] = useState<{
    open: boolean
    editing: GatewayKeyInfo | null
  }>({ open: false, editing: null })
  const [createdKey, setCreatedKey] = useState<GatewayKeyCreateResult | null>(null)
  const [revokeTarget, setRevokeTarget] = useState<GatewayKeyInfo | null>(null)

  const activeKeys = useMemo(
    () => state.keys.filter((item) => item.revokedAt === null),
    [state.keys],
  )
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

  const gatewayAddress =
    state.gateway?.url ??
    (state.gateway?.port !== null && state.gateway?.port !== undefined
      ? `http://${state.gateway.host}:${state.gateway.port}`
      : `http://${GATEWAY_DEFAULT_HOST}:${GATEWAY_DEFAULT_PORT}`)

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

      <GatewayKeyFormDialog
        open={keyFormState.open}
        editingKey={keyFormState.editing}
        providers={state.providers}
        onOpenChange={(next) => setKeyFormState((prev) => ({ ...prev, open: next }))}
        onCreate={async (input) => {
          const created = await actions.createKey(input)
          if (created.secret) {
            setCreatedKey(created)
          }
          return created
        }}
        onUpdate={async (patch) => {
          const updated = await actions.updateKey(patch)
          toast(t('providers.toast.keyUpdated'))
          return updated
        }}
        onRequestRevoke={(key) => setRevokeTarget(key)}
      />

      <GatewayKeyCreatedDialog
        created={createdKey}
        gatewayAddress={gatewayAddress}
        providers={state.providers}
        onClose={() => setCreatedKey(null)}
      />

      <RevokeKeyConfirmDialog
        target={revokeTarget}
        onClose={() => setRevokeTarget(null)}
        onConfirm={async (keyId) => {
          await actions.revokeKey(keyId)
          toast(t('providers.toast.keyRevoked'))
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
          bindAllMatchedAgents
          onImported={() => {
            const affectedAgents = [
              ...new Set([importing.agentId, ...(importing.sources?.map((s) => s.agentId) ?? [])]),
            ]
            setImporting(null)
            toast(t('providers.toast.providerAdded'))
            void actions.refresh()
            for (const aid of affectedAgents) {
              void reloadAgentProviderConfig(hostId, aid)
            }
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
        { id: 'gateway', setting: 'providers.gateway', searchOnly: true, render: () => null },
        { id: 'gateway-keys', setting: 'providers.keys', searchOnly: true, render: () => null },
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

  const gatewayVisible =
    state.providers.length > 0 ||
    activeKeys.length > 0 ||
    (state.gateway !== null && state.gateway.state !== 'stopped')
  const rows: RowDef[] = []

  if (gatewayVisible) {
    const gatewayGroup = group('gateway', t('providers.gateway.group'), {
      description: t('providers.gateway.description'),
    })
    const gatewayStatus = state.gateway ?? DEFAULT_GATEWAY_STATUS
    rows.push({
      id: 'gateway',
      setting: 'providers.gateway',
      group: gatewayGroup,
      layout: 'custom',
      render: () => (
        <GatewayRow
          gateway={gatewayStatus}
          todayRequests={state.todayRequests}
          todayErrors={state.todayErrors}
          onRetry={actions.retryGateway}
        />
      ),
    })

    const keysGroup = group('gateway-keys', t('providers.keys.group'), {
      count: activeKeys.length > 0 ? activeKeys.length : undefined,
      description: t('providers.keys.description'),
      actions: (
        <SetButton
          icon={<Icon icon={Add01Icon} size={14} />}
          onClick={() => setKeyFormState({ open: true, editing: null })}
        >
          {t('providers.keys.newKey')}
        </SetButton>
      ),
    })

    if (activeKeys.length === 0) {
      rows.push({
        id: 'gateway-keys',
        setting: 'providers.keys',
        group: keysGroup,
        layout: 'custom',
        render: () => <RowLine text={<RowText name={t('providers.keys.empty')} />} />,
      })
    } else {
      for (const item of activeKeys) {
        rows.push({
          id: `gateway-key:${item.id}`,
          setting: 'providers.keys',
          item: { name: item.name },
          group: keysGroup,
          layout: 'custom',
          render: () => (
            <GatewayKeyRow
              item={item}
              providers={state.providers}
              onEdit={(key) => setKeyFormState({ open: true, editing: key })}
              onRevoke={(key) => setRevokeTarget(key)}
            />
          ),
        })
      }
    }
  } else {
    rows.push(
      { id: 'gateway', setting: 'providers.gateway', searchOnly: true, render: () => null },
      { id: 'gateway-keys', setting: 'providers.keys', searchOnly: true, render: () => null },
    )
  }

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
      const hasKeys = activeKeys.some(
        (key) => key.providers === null || key.providers.includes(provider.id),
      )
      rows.push({
        id: `provider:${provider.id}`,
        setting: 'providers.list',
        item: { name: provider.name, description: hostOfEndpoints(provider.endpoints) },
        group: listGroup,
        layout: 'custom',
        open: () => openProviderSettings(provider.id),
        render: () => (
          <ProviderListRow provider={provider} usedByAgents={usedByAgents} hasKeys={hasKeys} />
        ),
      })
    }
  }

  if (discovered.length === 0) {
    rows.push({
      id: 'providers-discovered',
      setting: 'providers.discovered',
      searchOnly: true,
      render: () => null,
    })
  } else {
    const discoveredGroup = group('providers-discovered', t('providers.discovered.group'), {
      count: discovered.length,
      description: t('providers.discovered.description'),
    })
    for (const entry of discovered) {
      rows.push({
        id: `providers-discovered:${entry.agentId}:${entry.id}`,
        setting: 'providers.discovered',
        item: {
          name:
            entry.matchedProviderName ??
            entry.matchedPresetName ??
            entry.configKey ??
            entry.hostLabel,
          description: entry.sourceFileName,
        },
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
