// Lazy-loaded dialogs behind the Marketplace's + (the Add dialog) and the agent import flow.

import { lazy, Suspense, useMemo, type ReactNode } from 'react'
import { collectLocalSkillFolders } from '@shared/local-skill-batch'
import type { BundlePlan } from '@shared/market-community'
import type { MarketInspectItem } from '@shared/market-inspect'
import type { ThemeInstallResult } from '@shared/themes'
import { ReplaceDialog, type Conflict } from '@renderer/features/settings/theme-section'
import { isWeb } from '@renderer/lib/platform'
import { HostScopeContext, scopeOfHost, useHostScope } from '@renderer/stores/host-scope'
import { setMarketplaceTab } from '@renderer/stores/view'
import type { SmartAddTab } from './add-dialogs'
import { addWorkflowFromFile } from './workflow-actions'

const McpAddDialog = lazy(() =>
  import('./mcp-review').then((module) => ({ default: module.McpAddDialog })),
)
const LocalSkillPreviewDialog = lazy(() =>
  import('./local-skill-dialog').then((module) => ({ default: module.LocalSkillPreviewDialog })),
)
const LocalBundleInstallDialog = lazy(() =>
  import('./bundle-install').then((module) => ({ default: module.LocalBundleInstallDialog })),
)
const ImportFromAgentsDialog = lazy(() =>
  import('./import-dialog').then((module) => ({ default: module.ImportFromAgentsDialog })),
)
const SmartAddDialog = lazy(() =>
  import('./add-dialogs').then((module) => ({ default: module.SmartAddDialog })),
)

export interface MarketAddDialogsProps {
  smartAddTab: SmartAddTab | null
  onSmartAddTabChange: (next: SmartAddTab | null) => void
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
  smartAddTab,
  onSmartAddTabChange,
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
      {smartAddTab !== null && (
        <Suspense fallback={null}>
          <SmartAddDialog
            open
            initialTab={smartAddTab}
            onOpenChange={(open) => onSmartAddTabChange(open ? smartAddTab : null)}
            onInstallGithubItems={onInstallGithubItems}
            onInstallLocalItems={onInstallLocalItems}
            onOpenMcpPaste={(initialText) => onMcpDialogChange({ open: true, initialText })}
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
        </Suspense>
      )}

      {importHostId !== undefined && (
        <Suspense fallback={null}>
          <HostScopeContext.Provider value={scopeOfHost(importHostId)}>
            <ImportFromAgentsDialog
              open
              onOpenChange={(open) => {
                if (!open) onImportHostIdChange(undefined)
              }}
            />
          </HostScopeContext.Provider>
        </Suspense>
      )}

      {mcpDialog.open && (
        <Suspense fallback={null}>
          <McpAddDialog
            open
            initialText={mcpDialog.initialText}
            onOpenChange={(open) => onMcpDialogChange({ ...mcpDialog, open })}
            onAdded={() => setMarketplaceTab('installed', 'mcp')}
          />
        </Suspense>
      )}

      {localSkillFolders.length > 0 && (
        <Suspense fallback={null}>
          <LocalSkillPreviewDialog
            folders={localSkillFolders}
            sources={localSkillSources}
            onClose={onLocalSkillsClose}
            onAdded={() => setMarketplaceTab('installed', 'skills')}
          />
        </Suspense>
      )}

      {localBundlePlan !== null && (
        <Suspense fallback={null}>
          <LocalBundleInstallDialog
            plan={localBundlePlan}
            onClose={() => onLocalBundlePlanChange(null)}
            onInstalled={() => setMarketplaceTab('installed', 'mcp')}
          />
        </Suspense>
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
