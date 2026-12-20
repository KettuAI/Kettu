// Settings › Model providers section: compact header, discovered config strip,
// compact 4-column table (no "Used in"), and flat inline catalog empty state.

import { useCallback, useEffect, useState } from 'react'
import { Add01Icon, PlugSocketIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { DiscoveredConfigProvider, ModelProvider } from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { useHostContext } from '@renderer/lib/host-features'
import { agentName } from '@renderer/stores/agents'
import { reloadAgentProviderConfig } from '@renderer/stores/agent-providers'
import { useConnectionStore } from '@renderer/stores/connection'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  clearPendingProviderImport,
  loadHostProviders,
  useHostProviders,
  usePendingProviderImport,
  useProvidersActions,
} from '@renderer/stores/providers'
import { openProviderSettings, useViewStore } from '@renderer/stores/view'
import { ImportConfigProviderDialog } from '../agent-model-providers'
import { ControlError, SetButton, WindowRevokedNotice } from '../controls'
import type { GroupDef, RowDef, SectionDef } from '../model'
import { PendingCard } from '../rows'
import { AddProviderDialog, type AddProviderStart } from './add-provider-dialog'
import { hostOfEndpoints } from './helpers'
import { UpdateKeyDialog } from './provider-detail-dialogs'
import { ProviderDetailPage } from './provider-detail-page'
import { DiscoveredStrip, EmptyProvidersCatalog, ProviderListTable } from './providers-rows'
import './providers.css'

export function useProvidersSection(): SectionDef {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const { hostId, request } = useHostScope()
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'providers')
  const state = useHostProviders(hostId)
  const connectionRevoked = useConnectionStore((s) => s.agentHost === 'revoked')
  const windowRevoked = state.windowRevoked || connectionRevoked
  const actions = useProvidersActions()
  const [discovered, setDiscovered] = useState<DiscoveredConfigProvider[]>([])
  const [importing, setImporting] = useState<DiscoveredConfigProvider | null>(null)
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const [keyTarget, setKeyTarget] = useState<ModelProvider | null>(null)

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

  const [addState, setAddState] = useState<{ open: boolean; start: AddProviderStart }>({
    open: false,
    start: { kind: 'pick' },
  })
  const pendingImport = usePendingProviderImport()
  const activeImport =
    active && hostId === null && state.loaded && pendingImport ? pendingImport : null
  const dialogOpen = activeImport ? true : addState.open
  const dialogStart: AddProviderStart = activeImport
    ? { kind: 'import', draft: activeImport.draft, nonce: activeImport.nonce }
    : addState.start

  const presets = state.presets?.presets ?? []

  const openAdd = (start: AddProviderStart = { kind: 'pick' }) => {
    if (pendingImport) clearPendingProviderImport(pendingImport.nonce)
    setAddState({ open: true, start })
  }

  const handleRetry = (provider: ModelProvider) => {
    setRetryingId(provider.id)
    void actions
      .test({ providerId: provider.id })
      .then(() => actions.refresh())
      .finally(() => setRetryingId((cur) => (cur === provider.id ? null : cur)))
  }

  const hero = (
    <header className="kmp-head">
      <div className="kmp-head__row">
        <h1 className="ui-as-page-title">{t('sections.providers')}</h1>
        <span className="kmp-head__end">
          <SetButton
            icon={<Icon icon={Add01Icon} size={14} />}
            onClick={() => openAdd({ kind: 'pick' })}
          >
            {t('providers.list.addShort')}
          </SetButton>
        </span>
      </div>
      <p className="kmp-head__sub">{t('pages.providers', onHost)}</p>
    </header>
  )

  const base: Pick<SectionDef, 'id' | 'title' | 'description' | 'icon' | 'hero' | 'itemPage'> = {
    id: 'providers',
    title: t('sections.providers'),
    description: t('pages.providers', onHost),
    icon: PlugSocketIcon,
    hero,
    itemPage: (item: string) => <ProviderDetailPage providerId={item} />,
  }

  const dialogs = (
    <>
      <AddProviderDialog
        open={dialogOpen}
        start={dialogStart}
        presets={presets}
        existingProviders={state.providers}
        onOpenChange={(next) => {
          if (!next && activeImport) clearPendingProviderImport(activeImport.nonce)
          setAddState((prev) => ({ ...prev, open: next }))
        }}
        onTest={actions.test}
        onCreate={async (input) => {
          const added = await actions.createProvider(input)
          toast(t('providers.toast.providerAdded'))
          void actions
            .test({
              providerId: added.id,
              ...(input.balanceSpec !== undefined ? { balanceSpec: input.balanceSpec } : {}),
              ...(input.quotaSpec !== undefined ? { quotaSpec: input.quotaSpec } : {}),
            })
            .then(() => actions.refresh())
            .catch(() => {})
          return added
        }}
      />

      {keyTarget && (
        <UpdateKeyDialog
          open
          provider={keyTarget}
          onOpenChange={(open) => {
            if (!open) setKeyTarget(null)
          }}
          onSetKey={async (apiKey) => {
            const id = keyTarget.id
            await actions.setKey(id, apiKey)
            void actions.test({ providerId: id }).then(() => actions.refresh())
          }}
          onClearKey={async () => {
            await actions.clearKey(keyTarget.id)
          }}
        />
      )}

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

  const plainGroup: GroupDef = {
    id: 'providers-main',
    label: t('sections.providers'),
    plain: true,
    unlabeled: true,
  }

  const rows: RowDef[] = [
    {
      id: 'providers-list',
      setting: 'providers.list',
      group: plainGroup,
      layout: 'bare',
      render: () => (
        <div className="kmp-page">
          {windowRevoked && (
            <WindowRevokedNotice
              className={state.providers.length > 0 ? 'kmp-detail-alert' : undefined}
            />
          )}
          <DiscoveredStrip entries={discovered} onImport={setImporting} />
          {state.providers.length > 0 ? (
            <ProviderListTable
              providers={state.providers}
              retryingId={retryingId}
              onOpen={(id) => openProviderSettings(id)}
              onRetry={handleRetry}
              onChangeKey={setKeyTarget}
            />
          ) : windowRevoked ? null : (
            <EmptyProvidersCatalog
              presets={presets}
              onPickPreset={(preset) => openAdd({ kind: 'preset', preset })}
              onOpenAll={() => openAdd({ kind: 'pick' })}
              onPickCustom={() => openAdd({ kind: 'custom' })}
            />
          )}
        </div>
      ),
    },
    // Keep searchable rows for individual providers so Settings search navigates straight to them.
    ...state.providers.map((provider): RowDef => ({
      id: `provider:${provider.id}`,
      setting: 'providers.list',
      item: { name: provider.name, description: hostOfEndpoints(provider.endpoints) },
      searchOnly: true,
      open: () => openProviderSettings(provider.id),
      render: () => null,
    })),
  ]

  return {
    ...base,
    rows,
    footer: (
      <>
        {!windowRevoked && <ControlError error={state.error} wrap />}
        {dialogs}
      </>
    ),
  }
}
