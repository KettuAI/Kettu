// Shared controller and dialogs for the rail's Add menu and Import flow so they work from any
// Marketplace page (Discover, kind pages, Installed, Updates, Built into Kettu, Your listings,
// and item pages).

import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { collectLocalSkillFolders } from '@shared/local-skill-batch'
import type { BundlePlan } from '@shared/market-community'
import type { MarketInspectItem } from '@shared/market-inspect'
import type { ThemeInstallResult } from '@shared/themes'
import { toast } from '@renderer/components/ui/toast'
import type { Conflict } from '@renderer/features/settings/theme-section'
import { useReason } from '@renderer/features/settings/theme-reason'
import { basename } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadLocalThemes } from '@renderer/stores/themes'
import { openMarketplace, setMarketplaceTab } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { installSkill } from './actions'
import type { SmartAddTab } from './add-dialogs'
import { useAgentName } from './hooks'
import { buildAgentImportSummary, formatSourceList } from './import-model'
import { MarketAddDialogs } from './market-add-dialogs'
import { itemKey } from './model'
import { usePluginInstall } from './plugin-hooks'
import { retryWorkflows } from './workflow-actions'

export interface MarketAddController {
  importCount: number
  openAddGithub: () => void
  openAddLocal: () => void
  openAddMcp: (initialText?: string) => void
  openImportAgents: (targetHostId?: string | null) => void
  dialogs: ReactNode
}

export function useMarketAddController(): MarketAddController {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useMarketplaceStore } = scope
  const themeReason = useReason()
  const hostName = useHostName()
  const agentName = useAgentName()
  const locale = currentLocale()
  const pluginInstall = usePluginInstall()

  const [smartAddTab, setSmartAddTab] = useState<SmartAddTab | null>(null)
  const [mcpDialog, setMcpDialog] = useState<{ open: boolean; initialText: string }>({
    open: false,
    initialText: '',
  })
  const [importHostId, setImportHostId] = useState<string | null | undefined>(undefined)
  const [localSkillFolders, setLocalSkillFolders] = useState<string[]>([])
  const [localBundlePlan, setLocalBundlePlan] = useState<BundlePlan | null>(null)
  const [themeConflict, setThemeConflict] = useState<Conflict | null>(null)

  const discovery = useMarketplaceStore((s) => s.discovery)
  const skillsData = useMarketplaceStore((s) => s.skills)
  const keptSkills = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const importSummary = useMemo(
    () =>
      buildAgentImportSummary(
        discovery,
        skillsData?.own,
        keptSkills,
        agentName,
        t('mcp.project'),
        locale,
      ),
    [discovery, skillsData?.own, keptSkills, agentName, t, locale],
  )

  const refreshLocalThemes = useCallback(async () => {
    if (scope.hostId === null) {
      await loadLocalThemes({ bypassFreshness: true })
    }
  }, [scope.hostId])

  const handleThemeInstallResult = useCallback(
    async (name: string, result: ThemeInstallResult) => {
      if (result.status === 'conflict') {
        setThemeConflict(result)
        return
      }
      if (result.status === 'failed') {
        toast(t('toast.installFailed', { name, error: themeReason(result.error) }), undefined, {
          tone: 'warning',
        })
        return
      }
      if (result.status === 'installed') {
        await refreshLocalThemes()
        toast(t('redesign.smartAdd.themeInstalled', { name }), undefined, { tone: 'success' })
      }
    },
    [refreshLocalThemes, t, themeReason],
  )

  const handleInstallGithubItems = useCallback(
    (items: MarketInspectItem[], canonicalUrl: string) => {
      void (async () => {
        const single = items.length === 1
        for (const item of items) {
          const url = item.githubUrl ?? canonicalUrl
          if (item.kind === 'agent-plugin') {
            await pluginInstall.start(
              { kind: 'github', url },
              {
                onInstalled: () => {
                  if (single) setMarketplaceTab('installed', 'plugins')
                },
              },
            )
          } else if (item.kind === 'theme') {
            try {
              const res = await scope.request('market.installGithubTheme', { url, use: true })
              await handleThemeInstallResult(item.name, res)
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          } else if (item.kind === 'skill') {
            await installSkill(scope, { kind: 'github', url }, 'all', url)
          } else if (item.kind === 'workflow') {
            try {
              const entry = await scope.request('workflows.add', { kind: 'url', url })
              await retryWorkflows(scope)
              toast(t('redesign.smartAdd.workflowAdded', { name: item.name }), undefined, {
                tone: 'success',
              })
              if (single) {
                openMarketplace({
                  item: itemKey({ kind: 'workflow', id: entry.id }),
                  tab: 'installed',
                })
              }
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          } else if (item.kind === 'mcp-server') {
            setMcpDialog({ open: true, initialText: url })
          }
        }
      })()
    },
    [handleThemeInstallResult, pluginInstall, scope, t],
  )

  const handleInstallLocalItems = useCallback(
    (items: MarketInspectItem[]) => {
      void (async () => {
        const single = items.length === 1
        const skillFolders = collectLocalSkillFolders(items)
        for (const item of items) {
          const target = item.localPath
          if (!target || item.kind === 'skill') continue
          if (item.kind === 'agent-plugin') {
            await pluginInstall.start(
              { kind: 'local', path: target },
              {
                onInstalled: () => {
                  if (single) setMarketplaceTab('installed', 'plugins')
                },
              },
            )
          } else if (item.kind === 'theme') {
            try {
              const res = await scope.request('market.installLocalTheme', {
                path: target,
                use: true,
              })
              await handleThemeInstallResult(item.name, res)
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          } else if (item.kind === 'workflow' && item.workflowText) {
            try {
              const entry = await scope.request('workflows.add', {
                kind: 'file',
                name: basename(target) || `${item.slug ?? 'workflow'}.yaml`,
                text: item.workflowText,
              })
              await retryWorkflows(scope)
              toast(t('redesign.smartAdd.workflowAdded', { name: item.name }), undefined, {
                tone: 'success',
              })
              if (single) {
                openMarketplace({
                  item: itemKey({ kind: 'workflow', id: entry.id }),
                  tab: 'installed',
                })
              }
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          } else if (item.kind === 'mcp-server' && target.toLowerCase().endsWith('.mcpb')) {
            try {
              const staged = await scope.request('market.bundlePrepareLocal', { path: target })
              setLocalBundlePlan(staged)
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          }
        }
        if (skillFolders.length > 0) {
          setLocalSkillFolders(skillFolders)
        }
      })()
    },
    [handleThemeInstallResult, pluginInstall, scope, t],
  )

  const computerLabel =
    scope.hostId === null ? t('redesign.add.thisComputer') : hostName(scope.hostId)
  const importAgentsText = formatSourceList(importSummary.sourceNames, locale)

  const openAddGithub = useCallback(() => setSmartAddTab('github'), [])
  const openAddLocal = useCallback(() => setSmartAddTab('local'), [])
  const openAddMcp = useCallback(
    (initialText = '') => setMcpDialog({ open: true, initialText }),
    [],
  )
  const openImportAgents = useCallback(
    (targetHostId?: string | null) =>
      setImportHostId(targetHostId !== undefined ? targetHostId : scope.hostId),
    [scope.hostId],
  )

  const dialogs = (
    <MarketAddDialogs
      smartAddTab={smartAddTab}
      onSmartAddTabChange={setSmartAddTab}
      computerLabel={computerLabel}
      importCount={importSummary.total}
      importAgentsText={importAgentsText}
      importHostId={importHostId}
      onImportHostIdChange={setImportHostId}
      mcpDialog={mcpDialog}
      onMcpDialogChange={setMcpDialog}
      localSkillFolders={localSkillFolders}
      onLocalSkillFoldersChange={setLocalSkillFolders}
      localBundlePlan={localBundlePlan}
      onLocalBundlePlanChange={setLocalBundlePlan}
      themeConflict={themeConflict}
      onThemeConflictChange={setThemeConflict}
      onInstallGithubItems={handleInstallGithubItems}
      onInstallLocalItems={handleInstallLocalItems}
      onThemeInstallResult={handleThemeInstallResult}
      pluginDialogs={pluginInstall.dialogs}
    />
  )

  return {
    importCount: importSummary.total,
    openAddGithub,
    openAddLocal,
    openAddMcp,
    openImportAgents,
    dialogs,
  }
}
