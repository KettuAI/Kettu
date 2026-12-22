// Unified "Import from your agents" dialog: combines unimported MCP servers and external agent
// skills into one checklist while keeping the advanced MCP conflict review dialog reachable.

import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { displayTitle } from '@shared/marketplace'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { SetButton } from '@renderer/features/settings/controls'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { importExternalSkillAction } from './actions'
import { useAgentName } from './hooks'
import {
  buildAgentImportSummary,
  createImportSelectionOverrides,
  invertImportSelection,
  isImportKeySelected,
  resolveImportSelection,
  toggleAllImportKeys,
  toggleImportKey,
} from './import-model'
import { LocalSkillPreviewDialog } from './local-skill-dialog'
import { McpFileErrors, McpImportDialog } from './mcp-review'
import { serverSubject, skillSubject } from './tile-art'
import { ItemTile } from './tiles'

export function ImportFromAgentsDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog protected surface="install" open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="mx-import-dialog">
        {open && <ImportDialogInner onClose={() => onOpenChange(false)} />}
      </SettingsDialogContent>
    </Dialog>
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
  const hasReviewItems = summary.mcp.some((item) => item.needsReview)
  const fileErrors = discovery?.errors ?? []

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

  return (
    <>
      <SettingsDialogHeader title={t('marketplace:redesign.import.title')}>
        {t('marketplace:redesign.import.subtitle')}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        {summary.total === 0 ? (
          <p className="k-mkt-section-note">{t('marketplace:redesign.import.empty')}</p>
        ) : (
          <div className="mx-import-list">
            {selection.showSelectionBar && (
              <div
                className="mx-import-toolbar"
                role="toolbar"
                aria-label={t('marketplace:redesign.import.selectionToolbar')}
              >
                <span className="mx-import-toolbar__count">
                  {t('marketplace:redesign.import.selectionSummary', {
                    selected: selection.selectedCount,
                    total: selection.selectableCount,
                  })}
                </span>
                <div className="mx-import-toolbar__actions">
                  <SetButton
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      setSelectionOverrides((prev) =>
                        toggleAllImportKeys(
                          prev,
                          selection.selectableKeys,
                          selection.defaultSelected,
                        ),
                      )
                    }
                  >
                    {t(
                      selection.allSelected
                        ? 'marketplace:redesign.import.deselectAll'
                        : 'marketplace:redesign.import.selectAll',
                    )}
                  </SetButton>
                  <SetButton
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      setSelectionOverrides((prev) =>
                        invertImportSelection(
                          prev,
                          selection.selectableKeys,
                          selection.defaultSelected,
                        ),
                      )
                    }
                  >
                    {t('marketplace:redesign.import.invertSelection')}
                  </SetButton>
                </div>
              </div>
            )}
            {summary.mcp.map((item) => {
              const checked = !item.needsReview && isSelected(item.key)
              const content = (
                <>
                  <Checkbox
                    checked={checked}
                    disabled={item.needsReview || busy}
                    aria-label={item.row.name}
                    onCheckedChange={(value) => toggleKey(item.key, value === true)}
                  />
                  <ItemTile
                    subject={serverSubject({
                      id: item.row.id,
                      name: item.row.name,
                      spec: item.row.spec,
                      brand: null,
                    })}
                    size="compact"
                  />
                  <span className="mx-import-row__text">
                    <b>{item.row.name}</b>
                    <small>
                      {t('marketplace:redesign.import.mcpMeta', {
                        kind: t('marketplace:kind.mcp'),
                        sources: item.sourcesLabel,
                      })}
                    </small>
                  </span>
                </>
              )
              if (item.needsReview) {
                return (
                  <div key={item.key} className="mx-import-row">
                    {content}
                    <SetButton
                      size="sm"
                      variant="secondary"
                      onClick={() => setAdvancedTarget(item.row.id)}
                    >
                      {t('marketplace:mcp.review')}
                    </SetButton>
                  </div>
                )
              }
              return (
                <label key={item.key} className="mx-import-row mx-import-row--clickable">
                  {content}
                </label>
              )
            })}
            {summary.skills.map((skill) => {
              const checked = isSelected(skill.key)
              return (
                <label key={skill.key} className="mx-import-row mx-import-row--clickable">
                  <Checkbox
                    checked={checked}
                    disabled={busy}
                    onCheckedChange={(value) => toggleKey(skill.key, value === true)}
                  />
                  <ItemTile subject={skillSubject(skill.name)} size="compact" />
                  <span className="mx-import-row__text">
                    <b>{displayTitle(skill.name)}</b>
                    <small>
                      {t('marketplace:redesign.import.skillMeta', {
                        kind: t('marketplace:kind.skill'),
                        folder: skill.folderShort,
                      })}
                      {skill.installName !== null &&
                        skill.installName !== skill.name &&
                        ` · ${t('marketplace:skills.localPreview.installsAs', {
                          name: skill.installName,
                        })}`}
                    </small>
                  </span>
                </label>
              )
            })}
          </div>
        )}
        {fileErrors.length > 0 && (
          <div className="mx-import-errors">
            <McpFileErrors errors={fileErrors} />
          </div>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          <span className="mx-import-foot">
            <span>{t('marketplace:redesign.import.selected', { count: selectedCount })}</span>
            {discovery && (hasReviewItems || summary.mcp.length > 0) && (
              <button
                type="button"
                className="mx-inline-link"
                onClick={() => setAdvancedTarget('all')}
              >
                {t('marketplace:redesign.import.advanced')}
              </button>
            )}
          </span>
        }
      >
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <SetButton
          size="md"
          variant="primary"
          disabled={selectedCount === 0 || busy}
          loading={busy}
          onClick={() => void submit()}
        >
          {t('marketplace:redesign.import.confirm', { count: selectedCount })}
        </SetButton>
      </SettingsDialogFooter>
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
