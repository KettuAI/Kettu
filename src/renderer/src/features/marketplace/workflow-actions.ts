// The workflow library's reads and changes the Marketplace makes: reading it again, adding a workflow
// from a .yaml file picked on this computer, and adding or updating one from the Kettu Marketplace.

import { installedTextOf } from './installed-text'
import { communityName } from '@shared/market-community'
import type { MarketLocaleText } from '@shared/market-publish'
import { compareVersions } from '@shared/market-publish'
import { settledVersion, type BatchUpdateOutcome } from '@shared/marketplace-updates'
import { WORKFLOW_FILE_BYTES, type WireWorkflowEntry } from '@shared/workflow'
import { toast } from '@renderer/components/ui/toast'
import { downloadToastActions } from '@renderer/features/settings/proxy-action'
import { errorMessage } from '@renderer/lib/host'
import { prepareWorkflowForHostSave } from '@renderer/lib/workflow-host-save'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import { useHostScope, type HostScope } from '@renderer/stores/host-scope'
import { otherHosts, resolveHostLabel, useHostsStore } from '@renderer/stores/hosts'
import { busyKey, setBusy } from '@renderer/stores/marketplace'
import { useHostWorkflows, useWorkflowsStore } from '@renderer/stores/workflows'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { create } from 'zustand'
import { itemKey, updateFor } from './model'
import { choosesVersion, listingOrigin, WORKFLOW_FILE_KB } from './workflow-model'
import { workflowReady } from './ready'

// Bound to the namespace only: each call reads the language shown at the time.
const tm = i18n.getFixedT(null, 'marketplace')

/** The workflow whose page opens with its approval, for a button elsewhere that means it. */
export const useAskedReview = create<{ id: string | null }>(() => ({ id: null }))

const askReview = (id: string): void => useAskedReview.setState({ id })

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
    update: origin ? updateFor(standing, settledVersion(entry)) : null,
    takenDown: standing?.state === 'taken-down',
  }
}

/**
 * A new version of a workflow that the user has not approved yet: the one waiting beside the
 * approved one, or a newer one on its listing. `version` is null for a source without versions.
 */
export function useNewWorkflowVersion(entry: WireWorkflowEntry): { version: string | null } | null {
  const { update } = useWorkflowStanding(entry)
  if (!entry.pending && !update) return null
  return { version: newerVersion(entry.pending?.version ?? null, update) }
}

function newerVersion(a: string | null, b: string | null): string | null {
  if (!a) return b
  if (!b) return a
  return compareVersions(b, a) > 0 ? b : a
}

/**
 * Brings a Marketplace workflow's newer version beside the approved one, where it waits for the
 * user's approval and is never used before it: the approved version keeps running. Nothing is
 * fetched when the waiting version is already the newest. Opens the workflow's page, where the two
 * flow charts are compared and the new version approved, unless `stay`.
 */
export async function reviewWorkflowVersion(
  scope: HostScope,
  entry: WireWorkflowEntry,
  name: string,
  how: { tab?: MarketplaceTab; stay?: boolean; silentError?: boolean } = {},
): Promise<Extract<BatchUpdateOutcome, 'needs-review' | 'failed' | 'skipped'>> {
  const origin = listingOrigin(entry)
  const standing = origin
    ? scope.useMarketplaceStore.getState().communityInstalled?.standings[origin.listingId]
    : undefined
  const listed = origin ? updateFor(standing, settledVersion(entry)) : null
  const waiting = entry.pending?.version ?? null
  if (origin && listed && (!waiting || compareVersions(listed, waiting) > 0)) {
    const outcome = await addCommunityWorkflow(
      scope,
      { id: origin.listingId, name },
      { update: true, stay: true, silentSuccess: true, silentError: how.silentError },
    )
    if (outcome !== 'updated') return outcome
  }
  if (!how.stay) {
    askReview(entry.id)
    openMarketplace({
      item: itemKey({ kind: 'workflow', id: entry.id }),
      tab: how.tab ?? 'installed',
      ...(scope.hostId !== null ? { hostId: scope.hostId } : {}),
    })
  }
  return 'needs-review'
}

/**
 * Approves the new version the user compared, by the hash they were shown; it runs from then on.
 * Undo puts the user's own version back when the approval replaced one.
 */
export async function approveWorkflowVersion(
  scope: HostScope,
  entry: WireWorkflowEntry,
  hash: string,
  name: string,
): Promise<void> {
  const { replacedCopy } = await scope.request('workflows.approve', { workflowId: entry.id, hash })
  await retryWorkflows(scope)
  void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
  toast(
    tm('workflow.version.approvedToast', { name }),
    replacedCopy !== undefined
      ? {
          label: tm('redesign.toast.undo'),
          onClick: () => void undoWorkflowVersion(scope, entry.id, replacedCopy, name),
        }
      : undefined,
    {
      tone: 'success',
      ...(replacedCopy !== undefined && { description: tm('workflow.version.copyKept') }),
    },
  )
}

/** Keeps the user's own file over the waiting version they compared it with. */
export async function keepMyWorkflow(
  scope: HostScope,
  entry: WireWorkflowEntry,
  hash: string,
  name: string,
): Promise<void> {
  await scope.request('workflows.keepMine', { workflowId: entry.id, hash })
  await retryWorkflows(scope)
  toast(tm('workflow.version.keptToast', { name }), undefined, {
    tone: 'success',
    description: tm('workflow.version.keptNote'),
  })
}

async function undoWorkflowVersion(
  scope: HostScope,
  workflowId: string,
  copyId: string,
  name: string,
): Promise<void> {
  try {
    await scope.request('workflows.undoApprove', { workflowId, copyId })
    toast(tm('workflow.version.undoneToast', { name }), undefined, { tone: 'success' })
  } catch (error) {
    toast(tm('workflow.version.undoFailed', { error: errorMessage(error) }), undefined, {
      tone: 'warning',
    })
  }
  await retryWorkflows(scope)
  void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
}

/**
 * Adds a workflow listing to the host's library, or updates the one it has to the listing's
 * version: the host checks every file and the workflow before it writes it, unapproved unless
 * `how.approve` is set. A new one opens on its page, where its approval waits, unless `stay`.
 */
export async function addCommunityWorkflow(
  scope: HostScope,
  listing: { id: string; name: string; locales?: Record<string, MarketLocaleText> },
  how: {
    update?: boolean
    tab?: MarketplaceTab
    stay?: boolean
    approve?: boolean
    silentSuccess?: boolean
    silentError?: boolean
    /** Told why an install failed, whether or not a toast says so. */
    onError?: (message: string) => void
  } = {},
): Promise<Extract<BatchUpdateOutcome, 'updated' | 'failed' | 'skipped'>> {
  const busy = busyKey('community', listing.id)
  const market = scope.useMarketplaceStore
  if (market.getState().busy.includes(busy)) return 'skipped'
  setBusy(market, busy, true)
  try {
    // Approve covers a first install only: a new version of a workflow the user approved waits
    // beside it until they compare the two and approve it.
    const approve = how.approve === true && how.update !== true
    let entry = await scope.request('market.addCommunityWorkflow', {
      id: listing.id,
      ...(approve ? { approve: true } : {}),
    })
    // An older host may not approve on install: approve the first install it wrote, as shown.
    if (
      approve &&
      entry.approval === 'pending' &&
      entry.edited !== true &&
      !entry.pending &&
      entry.problems.length === 0 &&
      entry.hash
    ) {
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
    const displayName = installedTextOf(scope, currentLocale()).workflow(entry).name
    if (!how.silentSuccess) {
      const targetHost =
        scope.hostId !== null || otherHosts(useHostsStore.getState()).length > 0
          ? resolveHostLabel(scope.hostId)
          : null
      const undoAction = !how.update
        ? {
            label: tm('redesign.toast.undo'),
            onClick: () => {
              void scope
                .request('workflows.remove', { workflowId: entry.id })
                .then(async () => {
                  await retryWorkflows(scope)
                  void market.getState().loadCommunityInstalled(true)
                  toast(tm('toast.uninstalled', { name: displayName }), undefined, {
                    tone: 'success',
                  })
                })
                .catch(() => {})
            },
          }
        : undefined
      if (!how.update && how.approve && entry.approval === 'approved' && undoAction) {
        workflowReady(displayName, entry.id, undoAction.onClick)
      } else {
        toast(
          how.update
            ? choosesVersion(entry)
              ? tm('workflow.update.edited', { name: displayName })
              : tm('workflow.version.waitingToast', { name: displayName, version })
            : how.approve && entry.approval === 'approved'
              ? targetHost
                ? tm('multiHost.toast.workflowInstalledOn', { name: displayName, host: targetHost })
                : tm('toast.workflowInstalledApproved', { name: displayName })
              : targetHost
                ? tm('multiHost.toast.workflowAddedOn', { name: displayName, host: targetHost })
                : tm('toast.workflowAdded', { name: displayName }),
          undoAction,
          { tone: 'success' },
        )
      }
    }
    if (!how.update && !how.stay) {
      openMarketplace({
        item: itemKey({ kind: 'workflow', id: entry.id }),
        tab: how.tab ?? 'workflow',
        ...(scope.hostId !== null ? { hostId: scope.hostId } : {}),
      })
    }
    return 'updated'
  } catch (error) {
    how.onError?.(errorMessage(error))
    if (!how.silentError) {
      const retryHow = how.silentSuccess ? { ...how, silentSuccess: false } : how
      const { retry, proxy } = downloadToastActions(
        error,
        () => void addCommunityWorkflow(scope, listing, retryHow),
      )
      toast(
        tm(how.update ? 'toast.updateFailed' : 'toast.installFailed', {
          name: communityName(listing, currentLocale()),
          error: errorMessage(error),
        }),
        retry,
        { tone: 'warning', secondaryAction: proxy },
      )
    }
    return 'failed'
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
    const prepared = prepareWorkflowForHostSave(copiedText, scope.hostId)
    const saved = await scope.request('workflows.save', { text: prepared.text, approve: true })
    await retryWorkflows(scope)
    toast(tm('toast.workflowDuplicated', { name: saved.entry.name }), undefined, {
      tone: 'success',
      ...(prepared.notice ? { description: prepared.notice } : {}),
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
    const prepared = prepareWorkflowForHostSave(text, scope.hostId)
    const entry = await scope.request('workflows.add', {
      kind: 'file',
      name: file.name,
      text: prepared.text,
    })
    prepared.notifyIfStripped()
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
