// The workflow library's reads and changes the Marketplace makes: reading it again, adding a workflow
// from a .yaml file picked on this computer, and adding or updating one from the Kettu Marketplace.

import { communityName } from '@shared/market-community'
import type { MarketLocaleText } from '@shared/market-publish'
import { WORKFLOW_FILE_BYTES, type WireWorkflowEntry } from '@shared/workflow'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import { useHostScope, type HostScope } from '@renderer/stores/host-scope'
import { busyKey, setBusy } from '@renderer/stores/marketplace'
import { useHostWorkflows, useWorkflowsStore } from '@renderer/stores/workflows'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { itemKey, updateFor } from './model'
import { communityWorkflowName, listingOrigin, WORKFLOW_FILE_KB } from './workflow-model'

// Bound to the namespace only: each call reads the language shown at the time.
const tm = i18n.getFixedT(null, 'marketplace')

/** The workflows of the host the page shows, as last read. */
export function useWorkflows() {
  const { hostId } = useHostScope()
  return useHostWorkflows(hostId)
}

/** The library's workflow of a Kettu Marketplace listing; null while it has none. */
export function useListingWorkflow(listingId: string | null): WireWorkflowEntry | null {
  const { entries } = useWorkflows()
  if (!listingId) return null
  return entries.find((entry) => listingOrigin(entry)?.listingId === listingId) ?? null
}

/**
 * Where a workflow from the Kettu Marketplace stands with its listing: the newer version it offers,
 * or one that replaces a withdrawn version, and whether it was taken down.
 */
export function useWorkflowStanding(entry: WireWorkflowEntry): {
  update: string | null
  takenDown: boolean
} {
  const { useMarketplaceStore } = useHostScope()
  const origin = listingOrigin(entry)
  const standing = useMarketplaceStore((s) =>
    origin ? s.communityInstalled?.standings[origin.listingId] : undefined,
  )
  return {
    update: origin ? updateFor(standing, origin.version) : null,
    takenDown: standing?.state === 'taken-down',
  }
}

/**
 * Adds a workflow listing to the host's library, or updates the one it has to the listing's
 * version: the host checks every file and the workflow before it writes it, unapproved. A new one
 * opens on its page, where its approval waits, unless `stay`.
 */
export async function addCommunityWorkflow(
  scope: HostScope,
  listing: { id: string; name: string; locales?: Record<string, MarketLocaleText> },
  how: { update?: boolean; tab?: MarketplaceTab; stay?: boolean; approve?: boolean } = {},
): Promise<void> {
  const busy = busyKey('community', listing.id)
  const market = scope.useMarketplaceStore
  if (market.getState().busy.includes(busy)) return
  setBusy(market, busy, true)
  try {
    let entry = await scope.request('market.addCommunityWorkflow', { id: listing.id })
    // 一步安装并批准：用户在预览页已审阅步骤与依赖后可直接批准生效。
    if (how.approve && entry.approval === 'pending' && entry.problems.length === 0 && entry.hash) {
      try {
        entry = await scope.request('workflows.approve', {
          workflowId: entry.id,
          hash: entry.hash,
        })
      } catch {
        // 若文件在瞬间发生变更则回退到常规审批卡片，不丢失已安装条目。
      }
    }
    await retryWorkflows(scope)
    void market.getState().loadCommunityInstalled(true)
    const version = listingOrigin(entry)?.version ?? ''
    const displayName = communityWorkflowName(
      { name: entry.name || listing.name, locales: listing.locales },
      entry.workflow,
      currentLocale(),
    )
    toast(
      how.update
        ? tm('toast.workflowUpdated', { name: displayName, version })
        : how.approve && entry.approval === 'approved'
          ? tm('toast.workflowInstalledApproved', { name: displayName })
          : tm('toast.workflowAdded', { name: displayName }),
      undefined,
      { tone: 'success' },
    )
    if (!how.update && !how.stay) {
      openMarketplace({
        item: itemKey({ kind: 'workflow', id: entry.id }),
        tab: how.tab ?? 'workflow',
      })
    }
  } catch (error) {
    toast(
      tm(how.update ? 'toast.updateFailed' : 'toast.installFailed', {
        name: communityName(listing, currentLocale()),
        error: errorMessage(error),
      }),
      {
        label: i18n.t('common:actions.retry'),
        onClick: () => void addCommunityWorkflow(scope, listing, how),
      },
      { tone: 'warning' },
    )
  } finally {
    setBusy(market, busy, false)
  }
}

/** 切换工作流在新建会话与 Agent 建议中的启用/隐藏状态（#2853）。 */
export async function setWorkflowEnabled(
  scope: HostScope,
  workflowId: string,
  enabled: boolean,
): Promise<void> {
  try {
    await scope.request('workflows.setEnabled', { workflowId, enabled })
    await retryWorkflows(scope)
  } catch (error) {
    toast(tm('workflow.toggleFailed', { error: errorMessage(error) }), undefined, {
      tone: 'warning',
    })
  }
}

/**
 * 复制上游/内置/插件工作流为可自由编辑的本地副本，并立即在工作流编辑器中打开，
 * 避免直接篡改受上游更新跟踪的源文件。
 */
export async function duplicateWorkflow(
  scope: HostScope,
  entry: WireWorkflowEntry,
  openEditor: (workflowId: string, hostId: string | null) => void,
): Promise<void> {
  try {
    const read = await scope.request('workflows.read', { workflowId: entry.id })
    if (!read.text) {
      throw new Error(tm('workflow.file.gone'))
    }
    const copySuffix = tm('workflow.copySuffix')
    const copiedText = /^name:\s*(.+)$/m.test(read.text)
      ? read.text.replace(/^name:\s*(.+)$/m, (_match, raw: string) => {
          const trimmed = raw.trim()
          const unquoted =
            (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
            (trimmed.startsWith("'") && trimmed.endsWith("'"))
              ? trimmed.slice(1, -1)
              : trimmed
          const nextName = `${unquoted} ${copySuffix}`.replace(/"/g, '\\"')
          return `name: "${nextName}"`
        })
      : read.text
    const saved = await scope.request('workflows.save', { text: copiedText, approve: true })
    await retryWorkflows(scope)
    toast(tm('toast.workflowDuplicated', { name: saved.entry.name }), undefined, {
      tone: 'success',
    })
    openEditor(saved.entry.id, scope.hostId)
  } catch (error) {
    toast(tm('toast.duplicateFailed', { error: errorMessage(error) }), undefined, {
      tone: 'warning',
    })
  }
}

export function retryWorkflows(scope: HostScope): Promise<void> {
  return useWorkflowsStore.getState().load(scope.hostId)
}

/** Asks for a workflow file through the page's own file picker; null when the user closes it. */
function pickWorkflowFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.yaml,.yml'
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null), { once: true })
    input.addEventListener('cancel', () => resolve(null), { once: true })
    input.click()
  })
}

/** Shows the workflow just added, read again first so its page finds it. */
export async function showAdded(scope: HostScope, entry: WireWorkflowEntry): Promise<void> {
  await retryWorkflows(scope)
  openMarketplace({ item: itemKey({ kind: 'workflow', id: entry.id }), tab: 'workflow' })
}

/**
 * Picks a .yaml file, reads it here and hands its text to the host, which keeps it unapproved:
 * `added`, why it failed, or `closed` when the picker was closed.
 */
export async function addWorkflowFile(
  scope: HostScope,
): Promise<'added' | 'closed' | { error: string }> {
  const file = await pickWorkflowFile()
  if (!file) return 'closed'
  if (!/\.ya?ml$/i.test(file.name)) return { error: i18n.t('marketplace:workflow.add.notYaml') }
  if (file.size > WORKFLOW_FILE_BYTES) {
    return { error: i18n.t('marketplace:workflow.add.tooLarge', { size: WORKFLOW_FILE_KB }) }
  }
  try {
    const text = await file.text()
    const entry = await scope.request('workflows.add', { kind: 'file', name: file.name, text })
    await showAdded(scope, entry)
    return 'added'
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

/** The Add menu's file item: a failure shows as a toast, since no dialog is open. */
export function addWorkflowFromFile(scope: HostScope): void {
  void addWorkflowFile(scope).then((result) => {
    if (typeof result === 'object') {
      toast(i18n.t('marketplace:workflow.add.failed', { error: result.error }), undefined, {
        tone: 'warning',
      })
    }
  })
}
