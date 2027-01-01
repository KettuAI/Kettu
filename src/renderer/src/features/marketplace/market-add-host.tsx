// Shared controller and dialogs for the rail's + (the Add dialog) and the agent import flow so
// they work from any Marketplace page.

import { useCallback, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { BundlePlan } from '@shared/market-community'
import { combineMcpConfigTexts, type MarketInspectItem } from '@shared/market-inspect'
import {
  defaultSmartAddTab,
  type SmartAddKind,
  type SmartAddTab,
} from '@shared/marketplace-discover'
import { roleText, templateText } from '@shared/template-view'
import type { ThemeInstallResult } from '@shared/themes'
import { toast } from '@renderer/components/ui/toast'
import type { Conflict } from '@renderer/features/settings/theme-replace-dialog'
import { useReason } from '@renderer/features/settings/theme-reason'
import { basename } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { prepareWorkflowForHostSave } from '@renderer/lib/workflow-host-save'
import { useAvatarPacksStore } from '@renderer/stores/avatar-packs'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadLocalThemes } from '@renderer/stores/themes'
import { openMarketplace, setMarketplaceTab } from '@renderer/stores/view'
import { installSkill, releaseLocalItems } from './actions'
import { MarketAddDialogs } from './market-add-dialogs'
import { itemKey } from './model'
import { usePluginInstall } from './plugin-hooks'
import { installCardFolder } from '@renderer/stores/market-cards'
import {
  installBotTemplateFolder,
  installMarketRoleFolder,
} from '@renderer/stores/market-templates'
import { avatarPackReady, readyToast } from './ready'
import { retryWorkflows } from './workflow-actions'

export interface OpenAddOptions {
  kind?: SmartAddKind
  tab?: SmartAddTab
}

export interface MarketAddController {
  /** Opens the Add dialog: GitHub, a folder or file, or an MCP server, optionally pre-selecting a category. */
  openAdd: (options?: OpenAddOptions) => void
  /** Opens the Add dialog on its GitHub tab, as search with no results does. */
  openAddGithub: () => void
  /** Imports what the agents already have, from Installed › Skills › Found elsewhere. */
  openImportAgents: (targetHostId?: string | null) => void
  dialogs: ReactNode
}

export function useMarketAddController(): MarketAddController {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const themeReason = useReason()
  const pluginInstall = usePluginInstall()

  const [smartAdd, setSmartAdd] = useState<{ tab: SmartAddTab; kind: SmartAddKind } | null>(null)
  const [mcpDialog, setMcpDialog] = useState<{ open: boolean; initialText: string }>({
    open: false,
    initialText: '',
  })
  const [importHostId, setImportHostId] = useState<string | null | undefined>(undefined)
  const [localSkills, setLocalSkills] = useState<MarketInspectItem[]>([])
  const [localBundlePlan, setLocalBundlePlan] = useState<BundlePlan | null>(null)
  const [themeConflict, setThemeConflict] = useState<Conflict | null>(null)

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
        const mcpConfigs: string[] = []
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
            if (item.mcpConfigText) {
              mcpConfigs.push(item.mcpConfigText)
            } else {
              toast(
                t('toast.installFailed', {
                  name: item.name,
                  error: item.problem || t('mcp.badInput'),
                }),
                undefined,
                { tone: 'warning' },
              )
            }
          }
        }
        if (mcpConfigs.length > 0) {
          setMcpDialog({ open: true, initialText: combineMcpConfigTexts(mcpConfigs) })
        }
      })()
    },
    [handleThemeInstallResult, pluginInstall, scope, t],
  )

  const handleInstallLocalItems = useCallback(
    (items: MarketInspectItem[]) => {
      void (async () => {
        const single = items.length === 1
        const skills = items.filter((item) => item.kind === 'skill' && item.localPath)
        const mcpConfigs: string[] = []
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
              const prepared = prepareWorkflowForHostSave(item.workflowText, scope.hostId)
              const entry = await scope.request('workflows.add', {
                kind: 'file',
                name: basename(target) || `${item.slug ?? 'workflow'}.yaml`,
                text: prepared.text,
              })
              await retryWorkflows(scope)
              toast(t('redesign.smartAdd.workflowAdded', { name: item.name }), undefined, {
                tone: 'success',
                ...(prepared.notice ? { description: prepared.notice } : {}),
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
          } else if (item.kind === 'avatar-pack') {
            try {
              const res = await useAvatarPacksStore.getState().installFolder(target, scope.hostId)
              if (!res.ok) {
                toast(res.problems[0]?.message ?? t('appearance.installFailed'), undefined, {
                  tone: 'warning',
                })
              } else {
                avatarPackReady(res.pack.name)
                if (single) setMarketplaceTab('installed', 'themes')
              }
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          } else if (item.kind === 'card') {
            try {
              const added = await installCardFolder(scope.hostId, target)
              if (!added.ok) {
                toast(added.problems[0]?.message ?? t('cards.failed'), undefined, {
                  tone: 'warning',
                })
              } else {
                readyToast(t('get.ready.installed', { name: item.name }), t('cards.where'))
                if (single) setMarketplaceTab('installed', 'themes')
              }
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          } else if (item.kind === 'bot-template') {
            try {
              const added = await installBotTemplateFolder(scope.hostId, target)
              if (!added.ok) {
                toast(added.problems[0]?.message ?? t('templates.installFailed'), undefined, {
                  tone: 'warning',
                })
              } else {
                readyToast(
                  t('get.ready.installed', {
                    name: templateText(added.template, currentLocale()).name,
                  }),
                  t('templates.botWhere'),
                )
                if (single) setMarketplaceTab('installed', 'templates')
              }
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          } else if (item.kind === 'role') {
            try {
              const added = await installMarketRoleFolder(scope.hostId, target)
              if (!added.ok) {
                toast(added.problems[0]?.message ?? t('templates.installFailed'), undefined, {
                  tone: 'warning',
                })
              } else {
                readyToast(
                  t('get.ready.installed', {
                    name: roleText(added.role, currentLocale()).name,
                  }),
                  t('templates.roleWhere'),
                )
                if (single) setMarketplaceTab('installed', 'templates')
              }
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          } else if (item.kind === 'mcp-server') {
            if (target.toLowerCase().endsWith('.mcpb')) {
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
            } else if (item.mcpConfigText) {
              mcpConfigs.push(item.mcpConfigText)
            } else {
              toast(
                t('toast.installFailed', {
                  name: item.name,
                  error: item.problem || t('mcp.badInput'),
                }),
                undefined,
                { tone: 'warning' },
              )
            }
          }
        }
        if (mcpConfigs.length > 0) {
          setMcpDialog({ open: true, initialText: combineMcpConfigTexts(mcpConfigs) })
        }
        if (skills.length > 0) setLocalSkills(skills)
      })()
    },
    [handleThemeInstallResult, pluginInstall, scope, t],
  )

  const closeLocalSkills = useCallback(() => {
    releaseLocalItems(scope, localSkills)
    setLocalSkills([])
  }, [localSkills, scope])

  const openAdd = useCallback((options?: OpenAddOptions) => {
    const kind: SmartAddKind = options?.kind ?? 'auto'
    const tab: SmartAddTab = options?.tab ?? defaultSmartAddTab(kind)
    setSmartAdd({ tab, kind })
  }, [])
  const openAddGithub = useCallback(() => setSmartAdd({ tab: 'github', kind: 'auto' }), [])
  const openImportAgents = useCallback(
    (targetHostId?: string | null) =>
      setImportHostId(targetHostId !== undefined ? targetHostId : scope.hostId),
    [scope.hostId],
  )

  const dialogs = (
    <MarketAddDialogs
      smartAdd={smartAdd}
      onSmartAddChange={setSmartAdd}
      importHostId={importHostId}
      onImportHostIdChange={setImportHostId}
      mcpDialog={mcpDialog}
      onMcpDialogChange={setMcpDialog}
      localSkills={localSkills}
      onLocalSkillsClose={closeLocalSkills}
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
    openAdd,
    openAddGithub,
    openImportAgents,
    dialogs,
  }
}
