// Unified "Import from your agents" dialog: combines unimported MCP servers and external agent
// skills into one checklist while keeping the advanced MCP conflict review dialog reachable.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Download04Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { displayTitle } from '@shared/marketplace'
import { toast } from '@renderer/components/ui/toast'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { importExternalSkillAction } from './actions'
import { useAgentName } from './hooks'
import {
  buildAgentImportSummary,
  createImportSelectionOverrides,
  isImportKeySelected,
  resolveImportSelection,
  toggleAllImportKeys,
  toggleImportKey,
} from './import-model'
import { LocalSkillPreviewDialog } from './local-skill-dialog'
import {
  DialogPart,
  GlyphTile,
  MarketDialog,
  MarketDialogBody,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, Tray, TrayChoice } from './market-ui'
import { McpFileErrors, McpImportDialog } from './mcp-review'
import './market-installed.css'

export function ImportFromAgentsDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <MarketDialog open={open} onOpenChange={onOpenChange} surface="install">
      <ImportDialogInner onClose={() => onOpenChange(false)} />
    </MarketDialog>
  )
}

function ImportDialogInner({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const agentName = useAgentName()
  const locale = currentLocale()
  const discovery = scope.useMarketplaceStore((s) => s.discovery)
  const skillsData = scope.useMarketplaceStore((s) => s.skills)
  const keptSkills = scope.useSettingsStore((s) => s.settings.marketplace.skills)

  useEffect(() => {
    void scope.useMarketplaceStore.getState().loadDiscovery()
  }, [scope])

  const summary = useMemo(
    () =>
      buildAgentImportSummary(
        discovery,
        skillsData?.own,
        keptSkills,
        agentName,
        t('marketplace:mcp.project'),
        locale,
      ),
    [discovery, skillsData?.own, keptSkills, agentName, t, locale],
  )

  const [selectionOverrides, setSelectionOverrides] = useState(createImportSelectionOverrides)
  const [busy, setBusy] = useState(false)
  const [advancedTarget, setAdvancedTarget] = useState<string | null>(null)
  // Skills that need a name from the user, or whose made-up name is taken, asked about on their own.
  const [askFolders, setAskFolders] = useState<readonly string[]>([])

  const selection = useMemo(
    () => resolveImportSelection(summary, selectionOverrides),
    [summary, selectionOverrides],
  )

  const isSelected = (key: string): boolean =>
    isImportKeySelected(key, selection.defaultSelected, selectionOverrides)

  const toggleKey = (key: string, next: boolean) => {
    setSelectionOverrides((prev) =>
      toggleImportKey(prev, key, next, selection.defaultSelected, selection.selectableKeySet),
    )
  }

  const { selectedMcp, selectedSkills, selectedCount } = selection
  const fileErrors = discovery?.errors ?? []

  const toggleAll = () =>
    setSelectionOverrides((prev) =>
      toggleAllImportKeys(prev, selection.selectableKeys, selection.defaultSelected),
    )

  const submit = async () => {
    if (selectedCount === 0 || busy) return
    setBusy(true)
    let importedCount = 0
    let hasFailure = false
    try {
      if (selectedMcp.length > 0) {
        try {
          await scope.request('market.importMcp', {
            choices: selectedMcp.map((item) => ({
              id: item.row.id,
              name: item.row.name,
              agents: 'all' as const,
              another: false,
            })),
          })
          importedCount += selectedMcp.length
        } catch {
          hasFailure = true
          toast(t('marketplace:mcp.importFailed'), undefined, { tone: 'warning' })
        }
      }
      const ask: string[] = []
      for (const skill of selectedSkills) {
        if (skill.installName === null) {
          ask.push(skill.folder)
          continue
        }
        const res = await importExternalSkillAction(
          scope,
          { path: skill.path, agents: 'all' },
          { silent: true },
        )
        if (res === null) hasFailure = true
        else if (res.status === 'imported') importedCount++
        else if (skill.installName !== skill.name) ask.push(skill.folder)
      }
      void scope.useMarketplaceStore.getState().loadDiscovery()
      void scope.useMarketplaceStore.getState().loadSkills(false, true)
      if (importedCount > 0) {
        toast(t('marketplace:redesign.import.done', { count: importedCount }), undefined, {
          tone: 'success',
        })
      }
      if (ask.length > 0) setAskFolders(ask)
      else if (!hasFailure) onClose()
    } finally {
      setBusy(false)
    }
  }

  const part = (label: string, rows: ReactNode[]) =>
    rows.length > 0 && (
      <DialogPart label={label}>
        <Tray className="mkt-found-list">{rows}</Tray>
      </DialogPart>
    )
  return (
    <>
      <MarketDialogHead
        tile={<GlyphTile icon={Download04Icon} />}
        title={t('marketplace:redesign.import.title')}
        line={t('marketplace:redesign.import.subtitle')}
      />
      <MarketDialogBody>
        {summary.total === 0 && <p>{t('marketplace:redesign.import.empty')}</p>}
        {part(
          t('marketplace:market.kinds.mcp'),
          summary.mcp.map((item) => (
            <TrayChoice
              key={item.key}
              many
              on={!item.needsReview && isSelected(item.key)}
              disabled={item.needsReview || busy}
              title={item.row.name}
              line={item.sourcesLabel}
              onSelect={() => toggleKey(item.key, !isSelected(item.key))}
            >
              {item.needsReview && (
                <MarketButton onClick={() => setAdvancedTarget(item.row.id)}>
                  {t('marketplace:mcp.review')}
                </MarketButton>
              )}
            </TrayChoice>
          )),
        )}
        {part(
          t('marketplace:market.kinds.skills'),
          summary.skills.map((skill) => (
            <TrayChoice
              key={skill.key}
              many
              on={isSelected(skill.key)}
              disabled={busy}
              title={displayTitle(skill.name)}
              line={[
                skill.folderShort,
                skill.installName !== null &&
                  skill.installName !== skill.name &&
                  t('marketplace:skills.localPreview.installsAs', { name: skill.installName }),
              ]
                .filter(Boolean)
                .join(' · ')}
              onSelect={() => toggleKey(skill.key, !isSelected(skill.key))}
            />
          )),
        )}
        <McpFileErrors errors={fileErrors} />
      </MarketDialogBody>
      <MarketDialogFoot
        start={
          <>
            {selection.showSelectionBar && (
              <MarketButton look="quiet" disabled={busy} onClick={toggleAll}>
                {t(
                  selection.allSelected
                    ? 'marketplace:redesign.import.deselectAll'
                    : 'marketplace:redesign.import.selectAll',
                )}
              </MarketButton>
            )}
            {discovery && summary.mcp.length > 0 && (
              <MarketButton look="quiet" onClick={() => setAdvancedTarget('all')}>
                {t('marketplace:redesign.import.advanced')}
              </MarketButton>
            )}
          </>
        }
      >
        <MarketButton onClick={onClose}>{t('marketplace:market.do.cancel')}</MarketButton>
        <MarketButton
          look="main"
          disabled={selectedCount === 0}
          busy={busy}
          onClick={() => void submit()}
        >
          {t('marketplace:redesign.import.confirm', { count: selectedCount })}
        </MarketButton>
      </MarketDialogFoot>
      <LocalSkillPreviewDialog folders={askFolders} onClose={() => setAskFolders([])} />
      {advancedTarget && discovery && (
        <McpImportDialog
          discovery={discovery}
          target={advancedTarget}
          close={() => {
            setAdvancedTarget(null)
            void scope.useMarketplaceStore.getState().loadDiscovery()
          }}
        />
      )}
    </>
  )
}
