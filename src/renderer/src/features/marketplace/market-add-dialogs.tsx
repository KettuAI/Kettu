// Lazy-loaded dialogs behind the Marketplace's + (the Add dialog) and the agent import flow.

import { useMemo, type ReactNode } from 'react'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { collectLocalSkillFolders } from '@shared/local-skill-batch'
import type { BundlePlan } from '@shared/market-community'
import type { MarketInspectItem } from '@shared/market-inspect'
import type { SmartAddKind, SmartAddTab } from '@shared/marketplace-discover'
import type { ThemeInstallResult } from '@shared/themes'
import { ReplaceDialog, type Conflict } from '@renderer/features/settings/theme-replace-dialog'
import { isWeb } from '@renderer/lib/platform'
import { HostScopeContext, scopeOfHost, useHostScope } from '@renderer/stores/host-scope'
import { setMarketplaceTab } from '@renderer/stores/view'
import { addWorkflowFromFile } from './workflow-actions'

const McpAddDialog = lazyPart(() =>
  import('./mcp-review').then((module) => ({ default: module.McpAddDialog })),
)
const LocalSkillPreviewDialog = lazyPart(() =>
  import('./local-skill-dialog').then((module) => ({ default: module.LocalSkillPreviewDialog })),
)
const LocalBundleInstallDialog = lazyPart(() =>
  import('./bundle-install').then((module) => ({ default: module.LocalBundleInstallDialog })),
)
const ImportFromAgentsDialog = lazyPart(() =>
  import('./import-dialog').then((module) => ({ default: module.ImportFromAgentsDialog })),
)
const SmartAddDialog = lazyPart(() =>
  import('./add-dialogs').then((module) => ({ default: module.SmartAddDialog })),
)

export interface MarketAddDialogsProps {
  smartAdd: { tab: SmartAddTab; kind: SmartAddKind } | null
  onSmartAddChange: (next: { tab: SmartAddTab; kind: SmartAddKind } | null) => void
  importHostId: string | null | undefined
  onImportHostIdChange: (next: string | null | undefined) => void
  mcpDialog: { open: boolean; initialText: string }
  onMcpDialogChange: (next: { open: boolean; initialText: string }) => void
  localSkills: readonly MarketInspectItem[]
  onLocalSkillsClose: () => void
  localBundlePlan: BundlePlan | null
  onLocalBundlePlanChange: (next: BundlePlan | null) => void
  themeConflict: Conflict | null
  onThemeConflictChange: (next: Conflict | null) => void
  onInstallGithubItems: (items: MarketInspectItem[], canonicalUrl: string) => void
  onInstallLocalItems: (items: MarketInspectItem[]) => void
  onThemeInstallResult: (name: string, result: ThemeInstallResult) => Promise<void>
  pluginDialogs: ReactNode
}

export function MarketAddDialogs({
  smartAdd,
  onSmartAddChange,
  importHostId,
  onImportHostIdChange,
  mcpDialog,
  onMcpDialogChange,
  localSkills,
  onLocalSkillsClose,
  localBundlePlan,
  onLocalBundlePlanChange,
  themeConflict,
  onThemeConflictChange,
  onInstallGithubItems,
  onInstallLocalItems,
  onThemeInstallResult,
  pluginDialogs,
}: MarketAddDialogsProps) {
  const scope = useHostScope()
  const localSkillFolders = useMemo(() => collectLocalSkillFolders(localSkills), [localSkills])
  const localSkillSources = useMemo(
    () => new Map(localSkills.map((item) => [item.localPath ?? '', item.unpackedFrom])),
    [localSkills],
  )

  return (
    <>
      {smartAdd !== null && (
        <PartBoundary>
          <SmartAddDialog
            open
            initialTab={smartAdd.tab}
            initialKind={smartAdd.kind}
            onOpenChange={(open) => onSmartAddChange(open ? smartAdd : null)}
            onInstallGithubItems={onInstallGithubItems}
            onInstallLocalItems={onInstallLocalItems}
            onOpenMcpPaste={(initialText) => onMcpDialogChange({ open: true, initialText })}
            onServerAdded={() => setMarketplaceTab('installed', 'mcp')}
            onPickWebTheme={
              isWeb
                ? () =>
                    void window.kettu.themes
                      .install()
                      .then((res) => onThemeInstallResult('theme', res))
                : undefined
            }
            onPickWebWorkflow={isWeb ? () => addWorkflowFromFile(scope) : undefined}
          />
        </PartBoundary>
      )}

      {importHostId !== undefined && (
        <PartBoundary>
          <HostScopeContext.Provider value={scopeOfHost(importHostId)}>
            <ImportFromAgentsDialog
              open
              onOpenChange={(open) => {
                if (!open) onImportHostIdChange(undefined)
              }}
            />
          </HostScopeContext.Provider>
        </PartBoundary>
      )}

      {mcpDialog.open && (
        <PartBoundary>
          <McpAddDialog
            open
            initialText={mcpDialog.initialText}
            onOpenChange={(open) => onMcpDialogChange({ ...mcpDialog, open })}
            onAdded={() => setMarketplaceTab('installed', 'mcp')}
          />
        </PartBoundary>
      )}

      {localSkillFolders.length > 0 && (
        <PartBoundary>
          <LocalSkillPreviewDialog
            folders={localSkillFolders}
            sources={localSkillSources}
            onClose={onLocalSkillsClose}
            onAdded={() => setMarketplaceTab('installed', 'skills')}
          />
        </PartBoundary>
      )}

      {localBundlePlan !== null && (
        <PartBoundary>
          <LocalBundleInstallDialog
            plan={localBundlePlan}
            onClose={() => onLocalBundlePlanChange(null)}
            onInstalled={() => setMarketplaceTab('installed', 'mcp')}
          />
        </PartBoundary>
      )}

      <ReplaceDialog
        conflict={themeConflict}
        open={themeConflict !== null}
        onOpenChange={(open) => {
          if (!open) onThemeConflictChange(null)
        }}
        onReplace={(token) => {
          const name = themeConflict?.name ?? 'theme'
          onThemeConflictChange(null)
          void window.kettu.themes.replace(token).then((res) => onThemeInstallResult(name, res))
        }}
      />

      {pluginDialogs}
    </>
  )
}
