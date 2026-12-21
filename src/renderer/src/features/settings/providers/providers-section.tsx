// Settings › Model providers section: compact header, discovered config strip,
// compact 4-column table (no "Used in"), and flat inline catalog empty state.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Add01Icon, PlugSocketIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { DiscoveredConfigProvider, ModelProvider } from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import type { HostRequest } from '@renderer/lib/host'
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
import {
  applyProvidersDiscoverError,
  applyProvidersDiscoverResult,
  createProvidersSectionState,
  createStaleProviderTargetError,
  finishProviderRetry,
  isProvidersHostTargetCurrent,
  openAddProviderDialog,
  providersHostTargetOf,
  setAddProviderDialogOpen,
  setImportDialogTarget,
  setKeyDialogTarget,
  startProviderRetry,
  syncProvidersSectionState,
  type LiveProvidersHostTarget,
  type ProvidersHostTarget,
  type ProvidersSectionState,
} from './providers-section-state'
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
  const [sectionState, setSectionState] = useState<ProvidersSectionState>(() =>
    createProvidersSectionState(hostId),
  )
  const currentState = syncProvidersSectionState(sectionState, hostId, active)
  if (currentState !== sectionState) {
    setSectionState(currentState)
  }
  const { hostEpoch, discovered, importing, retrying, keyTarget, addState } = currentState
  const currentTarget = providersHostTargetOf(currentState)
  const retryingId = retrying?.providerId ?? null

  const liveTargetRef = useRef<LiveProvidersHostTarget>({
    hostId,
    hostEpoch,
    mounted: true,
    active,
  })
  const discoverSeqRef = useRef(0)
  const retrySeqRef = useRef(0)

  useLayoutEffect(() => {
    liveTargetRef.current = {
      hostId,
      hostEpoch,
      mounted: true,
      active,
    }
    discoverSeqRef.current += 1
  }, [hostId, hostEpoch, active])

  useEffect(() => {
    return () => {
      liveTargetRef.current = {
        ...liveTargetRef.current,
        mounted: false,
      }
      discoverSeqRef.current += 1
    }
  }, [])

  const refreshDiscoveredFor = useCallback(
    async (expectedTarget: ProvidersHostTarget, scopedRequest: HostRequest) => {
      if (
        !liveTargetRef.current.active ||
        !isProvidersHostTargetCurrent(liveTargetRef.current, expectedTarget)
      ) {
        return
      }
      const seq = ++discoverSeqRef.current
      try {
        const found = await scopedRequest('providers.discover', undefined)
        if (
          !liveTargetRef.current.active ||
          !isProvidersHostTargetCurrent(liveTargetRef.current, expectedTarget) ||
          discoverSeqRef.current !== seq
        ) {
          return
        }
        setSectionState((prev) =>
          applyProvidersDiscoverResult(prev, expectedTarget, seq, discoverSeqRef.current, found),
        )
      } catch {
        if (
          !liveTargetRef.current.active ||
          !isProvidersHostTargetCurrent(liveTargetRef.current, expectedTarget) ||
          discoverSeqRef.current !== seq
        ) {
          return
        }
        setSectionState((prev) =>
          applyProvidersDiscoverError(prev, expectedTarget, seq, discoverSeqRef.current),
        )
      }
    },
    [],
  )

  useEffect(() => {
    if (!active) return
    let alive = true
    const expectedTarget: ProvidersHostTarget = { hostId, hostEpoch }
    const seq = ++discoverSeqRef.current
    void loadHostProviders({ hostId, request })
    void request('providers.discover', undefined)
      .then((found) => {
        if (
          !alive ||
          discoverSeqRef.current !== seq ||
          !isProvidersHostTargetCurrent(liveTargetRef.current, expectedTarget)
        ) {
          return
        }
        setSectionState((prev) =>
          applyProvidersDiscoverResult(prev, expectedTarget, seq, discoverSeqRef.current, found),
        )
      })
      .catch(() => {
        if (
          !alive ||
          discoverSeqRef.current !== seq ||
          !isProvidersHostTargetCurrent(liveTargetRef.current, expectedTarget)
        ) {
          return
        }
        setSectionState((prev) =>
          applyProvidersDiscoverError(prev, expectedTarget, seq, discoverSeqRef.current),
        )
      })
    return () => {
      alive = false
      discoverSeqRef.current += 1
    }
  }, [active, hostId, hostEpoch, request])

  const pendingImport = usePendingProviderImport()
  const activeImport =
    active && hostId === null && state.loaded && pendingImport ? pendingImport : null
  const dialogOpen = activeImport ? true : addState.open
  const dialogStart: AddProviderStart = activeImport
    ? { kind: 'import', draft: activeImport.draft, nonce: activeImport.nonce }
    : addState.start

  const presets = state.presets?.presets ?? []

  const openAdd = (start: AddProviderStart = { kind: 'pick' }) => {
    if (!isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) return
    if (hostId === null && pendingImport) clearPendingProviderImport(pendingImport.nonce)
    setSectionState((prev) => openAddProviderDialog(prev, currentTarget, start))
  }

  const openImport = (entry: DiscoveredConfigProvider) => {
    if (!isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) return
    setSectionState((prev) => setImportDialogTarget(prev, currentTarget, entry))
  }

  const openChangeKey = (provider: ModelProvider) => {
    if (!isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) return
    setSectionState((prev) => setKeyDialogTarget(prev, currentTarget, provider))
  }

  const handleRetry = (provider: ModelProvider) => {
    if (!isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) return
    const seq = ++retrySeqRef.current
    setSectionState((prev) => startProviderRetry(prev, currentTarget, provider.id, seq))
    void actions
      .test({ providerId: provider.id })
      .then(() => actions.refresh())
      .catch(() => {})
      .finally(() => {
        setSectionState((prev) => finishProviderRetry(prev, currentTarget, provider.id, seq))
      })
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
          if (!isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) return
          if (!next && activeImport) clearPendingProviderImport(activeImport.nonce)
          setSectionState((prev) => setAddProviderDialogOpen(prev, currentTarget, next))
        }}
        onTest={async (input) => {
          if (!isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) {
            throw createStaleProviderTargetError()
          }
          return actions.test(input)
        }}
        onCreate={async (input) => {
          if (!isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) {
            throw createStaleProviderTargetError()
          }
          const added = await actions.createProvider(input)
          if (isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) {
            toast(t('providers.toast.providerAdded'))
          }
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
            if (!isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) return
            if (!open) {
              setSectionState((prev) => setKeyDialogTarget(prev, currentTarget, null))
            }
          }}
          onSetKey={async (apiKey) => {
            if (!isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) {
              throw createStaleProviderTargetError()
            }
            const id = keyTarget.id
            await actions.setKey(id, apiKey)
            void actions
              .test({ providerId: id })
              .then(() => actions.refresh())
              .catch(() => {})
          }}
          onClearKey={async () => {
            if (!isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) {
              throw createStaleProviderTargetError()
            }
            await actions.clearKey(keyTarget.id)
          }}
        />
      )}

      {importing && (
        <ImportConfigProviderDialog
          open
          targetHostId={hostId}
          onOpenChange={(open) => {
            if (!isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) return
            if (!open) {
              setSectionState((prev) => setImportDialogTarget(prev, currentTarget, null))
            }
          }}
          agentName={agentName(importing.agentId, hostId)}
          entry={importing}
          onImport={async (input) => {
            if (!isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) {
              throw createStaleProviderTargetError()
            }
            return request('providers.import', input)
          }}
          onImported={() => {
            const importedAgentId = importing.agentId
            void actions.refresh()
            void reloadAgentProviderConfig(hostId, importedAgentId)
            if (!isProvidersHostTargetCurrent(liveTargetRef.current, currentTarget)) return
            setSectionState((prev) => setImportDialogTarget(prev, currentTarget, null))
            toast(t('providers.toast.providerAdded'))
            void refreshDiscoveredFor(currentTarget, request)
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
          <DiscoveredStrip entries={discovered} onImport={openImport} />
          {state.providers.length > 0 ? (
            <ProviderListTable
              providers={state.providers}
              retryingId={retryingId}
              onOpen={(id) => openProviderSettings(id)}
              onRetry={handleRetry}
              onChangeKey={openChangeKey}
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
