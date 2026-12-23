// The batch of sessions being imported on each computer. It is kept outside the dialog that
// started it, which can be closed while the import goes on.

import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import { DEFAULT_IMPORT_BATCH_CONCURRENCY } from '@shared/session-import'
import { eventToast } from '@renderer/components/ui/toast'
import type { BatchImportItemState } from '@renderer/features/sidebar/import-sessions-model'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { useProjectsStore } from './projects'
import { openSessionImportDialog } from './session-import'
import { noProjectGroup, useSessionsStore } from './sessions'
import { useViewStore } from './view'

export interface ImportBatch {
  id: number
  hostId: string | null
  /** Everything goes into No project instead of each session's own. */
  noProject: boolean
  items: readonly BatchImportItemState[]
  /** The host made projects that its list here does not have yet. */
  addedProjects: boolean
  /** The user is done with it, so the dialog opens on the list again. */
  dismissed: boolean
}

interface ImportBatchState {
  /** The last batch of each computer, by `hostKey`. */
  batches: Record<string, ImportBatch>
  /** The batch on screen, which needs no notice when it ends. */
  viewing: number | null
}

export const useImportBatchStore = create<ImportBatchState>()(() => ({
  batches: {},
  viewing: null,
}))

const hostKey = (hostId: string | null): string => hostId ?? ''

/** The batch the dialog of a computer leads back to, null once the user is done with it. */
export function openBatchOf(hostId: string | null): ImportBatch | null {
  const batch = useImportBatchStore.getState().batches[hostKey(hostId)]
  return batch && !batch.dismissed ? batch : null
}

export function useImportBatch(hostId: string | null): ImportBatch | null {
  return useImportBatchStore((s) => s.batches[hostKey(hostId)] ?? null)
}

/** Whether any session of a batch, retries included, is queued or being imported. */
export function isBatchRunning(batch: Pick<ImportBatch, 'items'>): boolean {
  return batch.items.some((item) => item.status === 'pending' || item.status === 'running')
}

export function setViewedBatch(id: number | null): void {
  useImportBatchStore.setState({ viewing: id })
}

function batchById(id: number): ImportBatch | undefined {
  return Object.values(useImportBatchStore.getState().batches).find((batch) => batch.id === id)
}

function changeBatch(id: number, change: (batch: ImportBatch) => ImportBatch): void {
  const batch = batchById(id)
  if (!batch) return
  useImportBatchStore.setState((s) => ({
    batches: { ...s.batches, [hostKey(batch.hostId)]: change(batch) },
  }))
}

function changeItems(
  id: number,
  change: (item: BatchImportItemState) => BatchImportItemState,
): void {
  changeBatch(id, (batch) => ({ ...batch, items: batch.items.map(change) }))
}

/** Expands an imported session's group in the sidebar so the session is immediately visible. */
export function expandSidebarGroup(summary: SessionSummary, hostId: string | null): void {
  const group = summary.scratch
    ? noProjectGroup(hostId)
    : hostId !== null && hostOfPath(summary.projectPath) === null
      ? onHost(hostId, summary.projectPath)
      : summary.projectPath
  useViewStore.setState((s) => {
    if (!s.collapsedProjects[group]) return s
    const collapsedProjects = { ...s.collapsedProjects }
    delete collapsedProjects[group]
    return { collapsedProjects }
  })
}

/** Re-reads one host's projects after an import added some, null being this computer. */
async function refreshHostProjects(hostId: string | null): Promise<void> {
  if (hostId === null) return useProjectsStore.getState().refresh()
  const projects = await hostAt(hostId, 'projects.list', undefined)
  useProjectsStore.getState().setAll(projects, hostId)
}

/** Sends some of a batch's sessions in one request and keeps what became of each. */
async function sendItems(
  batch: ImportBatch,
  items: readonly BatchImportItemState[],
): Promise<void> {
  const { id, hostId } = batch
  // Kept as sent, so that a further retry goes to the folder that was chosen.
  const sent = new Map(items.map((item) => [item.key, item]))
  changeItems(id, (item) => {
    const now = sent.get(item.key)
    return now ? { ...now, status: 'running', error: undefined } : item
  })
  const failed = (message: string): Partial<BatchImportItemState> => ({
    status: 'error',
    error: { code: 'internal', message },
  })
  let outcome: (key: string) => Partial<BatchImportItemState>
  try {
    const result = await hostAt(hostId, 'sessions.importBatch', {
      items: items.map((item) => item.request),
      concurrency: DEFAULT_IMPORT_BATCH_CONCURRENCY,
      autoAddProject: true,
    })
    const byKey = new Map(
      result.results.map((r, i) => [r.clientKey ?? items[i]?.key ?? String(i), r]),
    )
    for (const { ok, session } of result.results) {
      if (!ok || !session) continue
      useSessionsStore.getState().upsert(session)
      expandSidebarGroup(session, hostId)
    }
    if (result.addedProjects.length > 0) {
      changeBatch(id, (current) => ({ ...current, addedProjects: true }))
    }
    outcome = (key) => {
      const r = byKey.get(key)
      if (r?.ok && r.session) {
        return {
          status: 'imported',
          importedSessionId: r.session.id,
          importedProjectPath: r.session.projectPath,
        }
      }
      return r?.error
        ? { status: 'error', error: r.error }
        : failed(i18n.t('sidebar:import.importFailed'))
    }
  } catch (error) {
    const message = errorMessage(error)
    outcome = () => failed(message)
  }
  changeItems(id, (item) => (sent.has(item.key) ? { ...item, ...outcome(item.key) } : item))
  settle(id)
}

/** Once nothing of a batch runs any more: reads the projects it added, and says how it went. */
function settle(id: number): void {
  const batch = batchById(id)
  if (!batch || isBatchRunning(batch)) return
  if (batch.addedProjects) {
    changeBatch(id, (current) => ({ ...current, addedProjects: false }))
    void refreshHostProjects(batch.hostId).catch(() => undefined)
  }
  if (useImportBatchStore.getState().viewing === id) return
  const count = (status: BatchImportItemState['status']): number =>
    batch.items.filter((item) => item.status === status).length
  const attention = count('error')
  const stopped = count('stopped')
  eventToast(
    {
      title: i18n.t('sidebar:import.batchNotice', { count: count('imported') }),
      description:
        [
          attention > 0 && i18n.t('sidebar:import.batchNoticeAttention', { count: attention }),
          stopped > 0 && i18n.t('sidebar:import.batchNoticeStopped', { count: stopped }),
        ]
          .filter(Boolean)
          .join(' · ') || undefined,
      warning: attention > 0,
    },
    {
      label: i18n.t('sidebar:import.batchNoticeShow'),
      onClick: () => openSessionImportDialog({ hostId: batch.hostId, noProject: batch.noProject }),
    },
  )
}

let lastId = 0

/**
 * Imports `items` on a computer, a few at a time, until none is queued. Null when a batch still
 * runs there. The promise resolves once all that were queued were sent and answered.
 */
export function startImportBatch(
  hostId: string | null,
  noProject: boolean,
  items: readonly BatchImportItemState[],
): { id: number; done: Promise<void> } | null {
  const last = openBatchOf(hostId)
  if (last && isBatchRunning(last)) return null
  const id = ++lastId
  const batch = { id, hostId, noProject, items, addedProjects: false, dismissed: false }
  useImportBatchStore.setState((s) => ({ batches: { ...s.batches, [hostKey(hostId)]: batch } }))
  return { id, done: sendQueued(id) }
}

async function sendQueued(id: number): Promise<void> {
  for (;;) {
    // Read anew each time, since the rest may have been stopped.
    const batch = batchById(id)
    const next = batch?.items.filter((item) => item.status === 'pending')
    if (!batch || !next?.length) return
    await sendItems(batch, next.slice(0, DEFAULT_IMPORT_BATCH_CONCURRENCY))
  }
}

export function stopRemaining(id: number): void {
  changeItems(id, (item) => (item.status === 'pending' ? { ...item, status: 'stopped' } : item))
}

/** Imports a failed session again, in `overrideCwd` when its own folder is gone. */
export async function retryImport(id: number, key: string, overrideCwd?: string): Promise<void> {
  const batch = batchById(id)
  const item = batch?.items.find((candidate) => candidate.key === key)
  if (!batch || batch.dismissed || item?.status !== 'error') return
  const request = overrideCwd
    ? { ...item.request, overrideCwd, projectPath: batch.noProject ? null : overrideCwd }
    : item.request
  await sendItems(batch, [{ ...item, request }])
}

/** Leaves a batch behind that has nothing running; one that has stays. */
export function dismissBatch(id: number): void {
  changeBatch(id, (batch) => (isBatchRunning(batch) ? batch : { ...batch, dismissed: true }))
}
