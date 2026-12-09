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
import { buildAgentImportSummary } from './import-model'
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
    <Dialog open={open} onOpenChange={onOpenChange}>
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

  const defaultSelected = useMemo(() => {
    const keys = new Set<string>()
    for (const item of summary.mcp) {
      if (!item.needsReview) keys.add(item.key)
    }
    const seenSkillNames = new Set<string>()
    for (const item of summary.skills) {
      if (seenSkillNames.has(item.name)) continue
      seenSkillNames.add(item.name)
      keys.add(item.key)
    }
    return keys
  }, [summary])

  const [unchecked, setUnchecked] = useState<Set<string>>(() => new Set())
  const [checkedExtra, setCheckedExtra] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const [advancedTarget, setAdvancedTarget] = useState<string | null>(null)

  const isSelected = (key: string): boolean =>
    defaultSelected.has(key) ? !unchecked.has(key) : checkedExtra.has(key)

  const toggleKey = (key: string, next: boolean) => {
    if (defaultSelected.has(key)) {
      setUnchecked((prev) => {
        const copy = new Set(prev)
        if (next) copy.delete(key)
        else copy.add(key)
        return copy
      })
    } else {
      setCheckedExtra((prev) => {
        const copy = new Set(prev)
        if (next) copy.add(key)
        else copy.delete(key)
        return copy
      })
    }
  }

  const selectedMcp = summary.mcp.filter((item) => !item.needsReview && isSelected(item.key))
  const selectedSkills = summary.skills.filter((item) => isSelected(item.key))
  const selectedCount = selectedMcp.length + selectedSkills.length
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
      for (const skill of selectedSkills) {
        const res = await importExternalSkillAction(
          scope,
          { path: skill.path, agents: 'all' },
          { silent: true },
        )
        if (res === null) hasFailure = true
        else if (res.status === 'imported') importedCount++
      }
      void scope.useMarketplaceStore.getState().loadDiscovery()
      void scope.useMarketplaceStore.getState().loadSkills(false, true)
      if (importedCount > 0) {
        toast(t('marketplace:redesign.import.done', { count: importedCount }), undefined, {
          tone: 'success',
        })
      }
      if (!hasFailure) onClose()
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
            {summary.mcp.map((item) => {
              const checked = !item.needsReview && isSelected(item.key)
              return (
                <div key={item.key} className="mx-import-row">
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
                  {item.needsReview && (
                    <SetButton
                      size="sm"
                      variant="secondary"
                      onClick={() => setAdvancedTarget(item.row.id)}
                    >
                      {t('marketplace:mcp.review')}
                    </SetButton>
                  )}
                </div>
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
