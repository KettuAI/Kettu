// Applies synced command/role markdown files and workflow YAML files with per-item error isolation.

import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../json-file'
import type { SyncApplyItemOutcome } from './manager'
import type { PortableCommandRoleItem, PortableWorkflowItem } from './provider'

const FILE_MODE = 0o600
const SAFE_NAME_RE = /^[a-zA-Z0-9._-]+$/

export function sanitizeSyncFileStem(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^\.+/, '')
  return cleaned.length > 0 && SAFE_NAME_RE.test(cleaned) ? cleaned.slice(0, 120) : 'item'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface PendingSyncFileOps {
  commandsDir: string
  rolesDir: string
  workflowsDir: string
  commandRoleUpserts: ReadonlyArray<{ itemId: string; item: PortableCommandRoleItem }>
  workflowUpserts: ReadonlyArray<{ itemId: string; item: PortableWorkflowItem; stem: string }>
  commandRoleDeletes: ReadonlyArray<{ itemId: string; kind: string; stem: string }>
  workflowFileDeletes: ReadonlyArray<{ itemId: string; stem: string }>
  upsertOutcomes: SyncApplyItemOutcome[]
  deleteOutcomes: SyncApplyItemOutcome[]
  workflowDeletes: string[]
  log?: { warn(message: string): void }
}

/** Writes and deletes synced command, role, and workflow files, isolating per-file I/O errors. */
export async function applySyncFileOps(ops: PendingSyncFileOps): Promise<boolean> {
  let workflowsTouched = false

  for (const { itemId, item } of ops.commandRoleUpserts) {
    const targetDir = item.kind === 'role' ? ops.rolesDir : ops.commandsDir
    try {
      await mkdir(targetDir, { recursive: true })
      await writeFileAtomic(
        join(targetDir, `${sanitizeSyncFileStem(item.name)}.md`),
        item.content,
        FILE_MODE,
      )
    } catch (error: unknown) {
      const reason = errorMessage(error)
      ops.log?.warn(`Failed to write synced ${item.kind} "${item.name}": ${reason}`)
      ops.upsertOutcomes.push({ domain: 'commands-roles', itemId, status: 'failed', reason })
    }
  }

  for (const { itemId, item, stem } of ops.workflowUpserts) {
    try {
      await mkdir(ops.workflowsDir, { recursive: true })
      await writeFileAtomic(join(ops.workflowsDir, `${stem}.yaml`), item.content, FILE_MODE)
      // Remove legacy .yml/.md siblings so WorkflowLibrary and sync never see duplicate files.
      await Promise.all([
        rm(join(ops.workflowsDir, `${stem}.yml`), { force: true }).catch(() => {}),
        rm(join(ops.workflowsDir, `${stem}.md`), { force: true }).catch(() => {}),
      ])
      workflowsTouched = true
    } catch (error: unknown) {
      const reason = errorMessage(error)
      ops.log?.warn(`Failed to write synced workflow "${stem}": ${reason}`)
      ops.upsertOutcomes.push({ domain: 'workflows', itemId, status: 'failed', reason })
    }
  }

  for (const { itemId, kind, stem } of ops.commandRoleDeletes) {
    const dir = kind === 'role' ? ops.rolesDir : ops.commandsDir
    try {
      await rm(join(dir, `${stem}.md`), { force: true })
      ops.deleteOutcomes.push({ domain: 'commands-roles', itemId, status: 'applied' })
    } catch (error: unknown) {
      const reason = errorMessage(error)
      ops.log?.warn(`Failed to remove synced ${kind} "${stem}": ${reason}`)
      ops.deleteOutcomes.push({ domain: 'commands-roles', itemId, status: 'failed', reason })
    }
  }

  for (const { itemId, stem } of ops.workflowFileDeletes) {
    const results = await Promise.allSettled([
      rm(join(ops.workflowsDir, `${stem}.yaml`), { force: true }),
      rm(join(ops.workflowsDir, `${stem}.yml`), { force: true }),
      rm(join(ops.workflowsDir, `${stem}.md`), { force: true }),
    ])
    const rejected = results.find((res): res is PromiseRejectedResult => res.status === 'rejected')
    if (rejected) {
      const reason = errorMessage(rejected.reason)
      ops.log?.warn(`Failed to remove synced workflow "${stem}": ${reason}`)
      ops.deleteOutcomes.push({ domain: 'workflows', itemId, status: 'failed', reason })
    } else {
      ops.deleteOutcomes.push({ domain: 'workflows', itemId, status: 'applied' })
      ops.workflowDeletes.push(stem)
      workflowsTouched = true
    }
  }

  return workflowsTouched
}
