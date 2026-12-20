// Lazy-loaded dialogs backing the Marketplace rail's Add menu and Import flow.

import { lazy, Suspense, type ReactNode } from 'react'
import type { BundlePlan } from '@shared/market-community'
import type { MarketInspectItem } from '@shared/market-inspect'
import type { ThemeInstallResult } from '@shared/themes'
import { ReplaceDialog, type Conflict } from '@renderer/features/settings/theme-section'
import { isWeb } from '@renderer/lib/platform'
import { HostScopeContext, scopeOfHost, useHostScope } from '@renderer/stores/host-scope'
import { setMarketplaceTab } from '@renderer/stores/view'
import type { SmartAddTab } from './add-dialogs'
import { openPublishSheet } from './publish-flow'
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
  computerLabel: string
  importCount: number
  importAgentsText: string
  importHostId: string | null | undefined
  onImportHostIdChange: (next: string | null | undefined) => void
  mcpDialog: { open: boolean; initialText: string }
  onMcpDialogChange: (next: { open: boolean; initialText: string }) => void
  localSkillFolders: readonly string[]
  onLocalSkillFoldersChange: (next: string[]) => void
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
  computerLabel,
  importCount,
  importAgentsText,
  importHostId,
  onImportHostIdChange,
  mcpDialog,
  onMcpDialogChange,
  localSkillFolders,
  onLocalSkillFoldersChange,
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

  return (
    <>
      {smartAddTab !== null && (
        <Suspense fallback={null}>
          <SmartAddDialog
            open
            initialTab={smartAddTab}
            onOpenChange={(open) => onSmartAddTabChange(open ? smartAddTab : null)}
            computerName={computerLabel}
            importCount={importCount}
            importAgentsText={importAgentsText}
            onInstallGithubItems={onInstallGithubItems}
            onInstallLocalItems={onInstallLocalItems}
            onSwitchToPublishGithub={(url) => openPublishSheet({ github: url })}
            onOpenMcpPaste={(initialText) => onMcpDialogChange({ open: true, initialText })}
            onOpenImport={() => onImportHostIdChange(scope.hostId)}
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
            onClose={() => onLocalSkillFoldersChange([])}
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
