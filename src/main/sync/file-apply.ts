// Applies synced command/role markdown files and workflow YAML files with whole-batch collision
// guards and per-item error isolation.

import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { decodeSyncItemId } from '@shared/config-sync'
import { writeFileAtomic } from '../json-file'
import type { SyncApplyItemOutcome } from './manager'
import type { PortableCommandRoleItem, PortableWorkflowItem } from './provider'

const FILE_MODE = 0o600
const SAFE_NAME_RE = /^[a-zA-Z0-9._-]+$/
const WINDOWS_RESERVED_STEM_RE =
  /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:[ ]*\.|$)/i

export function sanitizeSyncFileStem(id: string): string {
  const cleaned = id
    .normalize('NFC')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/^\.+/, '')
  return cleaned.length > 0 && SAFE_NAME_RE.test(cleaned) ? cleaned.slice(0, 120) : 'item'
}

/** Canonical comparison key after NFC normalization, sanitization, truncation, and case folding. */
export function canonicalSyncStem(raw: string): string {
  return sanitizeSyncFileStem(raw).normalize('NFC').toLowerCase()
}

function isWindowsReservedSyncStem(stem: string): boolean {
  return WINDOWS_RESERVED_STEM_RE.test(stem)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function rawCommandRoleDeleteStem(itemId: string, fallback: string): string {
  const decoded = decodeSyncItemId(itemId) ?? itemId
  const colon = decoded.indexOf(':')
  if (colon > 0) {
    const rest = decoded.slice(colon + 1)
    if (rest.length > 0) return rest
  }
  return fallback
}

function rawWorkflowDeleteStem(itemId: string): string {
  return decodeSyncItemId(itemId) ?? itemId
}

async function readDiskStemsByCanonical(
  dir: string,
  stripExtension: (fileName: string) => string | null,
): Promise<Map<string, Set<string>>> {
  const byCanonical = new Map<string, Set<string>>()
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return byCanonical
  }
  for (const name of entries) {
    const stem = stripExtension(name)
    if (stem === null || stem.length === 0) continue
    const key = canonicalSyncStem(stem)
    let bucket = byCanonical.get(key)
    if (!bucket) {
      bucket = new Set<string>()
      byCanonical.set(key, bucket)
    }
    bucket.add(stem.normalize('NFC'))
  }
  return byCanonical
}

function findDiskConflict(bucket: ReadonlySet<string> | undefined, rawNfc: string): string | null {
  if (!bucket) return null
  for (const existing of bucket) {
    if (existing !== rawNfc) return existing
  }
  return null
}

function removeDiskStem(byCanonical: Map<string, Set<string>>, key: string, rawNfc: string): void {
  const bucket = byCanonical.get(key)
  if (!bucket) return
  bucket.delete(rawNfc)
  if (bucket.size === 0) byCanonical.delete(key)
}

interface PlannedDelete {
  itemId: string
  rawNfc: string
  sanitized: string
  key: string
}

interface PlannedUpsert<T> {
  itemId: string
  rawNfc: string
  sanitized: string
  key: string
  payload: T
}

interface ApplyDirParams<T> {
  dir: string
  domain: 'commands-roles' | 'workflows'
  label: string
  platform: NodeJS.Platform
  stripExtension: (fileName: string) => string | null
  deletes: ReadonlyArray<{ itemId: string; rawStem: string }>
  upserts: ReadonlyArray<{ itemId: string; rawStem: string; payload: T }>
  removeFiles: (sanitized: string) => Promise<void>
  writeFiles: (sanitized: string, payload: T) => Promise<void>
  upsertOutcomes: SyncApplyItemOutcome[]
  deleteOutcomes: SyncApplyItemOutcome[]
  onDeleted?: (sanitized: string) => void
  onWritten?: (sanitized: string) => void
  log?: { warn(message: string): void }
}

/**
 * Validates all deletes and upserts for one target folder against disk files and each other before
 * touching disk: deletes run first (supporting case-only renames), then non-colliding upserts.
 */
async function applyDirFileOps<T>(params: ApplyDirParams<T>): Promise<void> {
  if (params.deletes.length === 0 && params.upserts.length === 0) return

  const diskByCanonical = await readDiskStemsByCanonical(params.dir, params.stripExtension)
  const isWin = params.platform === 'win32'

  // Index upserts by canonical key so lossy deletes (e.g. ".hidden") cannot target a colliding upsert.
  const upsertRawByCanonical = new Map<string, string>()
  for (const entry of params.upserts) {
    const rawNfc = entry.rawStem.normalize('NFC')
    const key = canonicalSyncStem(rawNfc)
    if (!upsertRawByCanonical.has(key)) upsertRawByCanonical.set(key, rawNfc)
  }

  // 1. Pre-check all deletes against Windows reserved names, existing disk files, and each other.
  const approvedDeletes: PlannedDelete[] = []
  const seenDeleteByCanonical = new Map<string, string>()
  for (const entry of params.deletes) {
    const rawNfc = entry.rawStem.normalize('NFC')
    const sanitized = sanitizeSyncFileStem(rawNfc)
    const key = canonicalSyncStem(rawNfc)
    if (isWin && isWindowsReservedSyncStem(sanitized)) {
      const reason = `Windows reserved filename "${sanitized}" is not allowed`
      params.log?.warn(`Skipped synced ${params.label} delete "${rawNfc}": ${reason}`)
      params.deleteOutcomes.push({
        domain: params.domain,
        itemId: entry.itemId,
        status: 'failed',
        reason,
      })
      continue
    }
    const diskConflict = findDiskConflict(diskByCanonical.get(key), rawNfc)
    if (diskConflict !== null) {
      const reason = `Filename collision with existing "${diskConflict}" (sanitized stem "${sanitized}")`
      params.log?.warn(`Skipped synced ${params.label} delete "${rawNfc}": ${reason}`)
      params.deleteOutcomes.push({
        domain: params.domain,
        itemId: entry.itemId,
        status: 'failed',
        reason,
      })
      continue
    }
    const priorDelete = seenDeleteByCanonical.get(key)
    if (priorDelete !== undefined && priorDelete !== rawNfc) {
      const reason = `Filename collision with "${priorDelete}" (sanitized stem "${sanitized}")`
      params.log?.warn(`Skipped synced ${params.label} delete "${rawNfc}": ${reason}`)
      params.deleteOutcomes.push({
        domain: params.domain,
        itemId: entry.itemId,
        status: 'failed',
        reason,
      })
      continue
    }
    const collidingUpsert = upsertRawByCanonical.get(key)
    if (rawNfc !== sanitized && collidingUpsert !== undefined && collidingUpsert !== rawNfc) {
      const reason = `Filename collision with "${collidingUpsert}" (sanitized stem "${sanitized}")`
      params.log?.warn(`Skipped synced ${params.label} delete "${rawNfc}": ${reason}`)
      params.deleteOutcomes.push({
        domain: params.domain,
        itemId: entry.itemId,
        status: 'failed',
        reason,
      })
      continue
    }
    seenDeleteByCanonical.set(key, rawNfc)
    approvedDeletes.push({ itemId: entry.itemId, rawNfc, sanitized, key })
  }

  // 2. Execute approved deletes before upserts so case-only renames free the old filename first.
  for (const del of approvedDeletes) {
    try {
      await params.removeFiles(del.sanitized)
      removeDiskStem(diskByCanonical, del.key, del.rawNfc)
      params.deleteOutcomes.push({ domain: params.domain, itemId: del.itemId, status: 'applied' })
      params.onDeleted?.(del.sanitized)
    } catch (error: unknown) {
      const reason = errorMessage(error)
      params.log?.warn(`Failed to remove synced ${params.label} "${del.sanitized}": ${reason}`)
      params.deleteOutcomes.push({
        domain: params.domain,
        itemId: del.itemId,
        status: 'failed',
        reason,
      })
    }
  }

  // 3. Whole-batch pre-check for all upserts against remaining disk files and earlier batch items.
  const approvedUpserts: PlannedUpsert<T>[] = []
  const claimedByCanonical = new Map<string, string>()
  for (const entry of params.upserts) {
    const rawNfc = entry.rawStem.normalize('NFC')
    const sanitized = sanitizeSyncFileStem(rawNfc)
    const key = canonicalSyncStem(rawNfc)
    if (isWin && isWindowsReservedSyncStem(sanitized)) {
      const reason = `Windows reserved filename "${sanitized}" is not allowed`
      params.log?.warn(`Skipped synced ${params.label} "${rawNfc}": ${reason}`)
      params.upsertOutcomes.push({
        domain: params.domain,
        itemId: entry.itemId,
        status: 'failed',
        reason,
      })
      continue
    }
    const diskConflict = findDiskConflict(diskByCanonical.get(key), rawNfc)
    if (diskConflict !== null) {
      const reason = `Filename collision with existing "${diskConflict}" (sanitized stem "${sanitized}")`
      params.log?.warn(`Skipped synced ${params.label} "${rawNfc}": ${reason}`)
      params.upsertOutcomes.push({
        domain: params.domain,
        itemId: entry.itemId,
        status: 'failed',
        reason,
      })
      continue
    }
    const prior = claimedByCanonical.get(key)
    if (prior !== undefined && prior !== rawNfc) {
      const reason = `Filename collision with "${prior}" (sanitized stem "${sanitized}")`
      params.log?.warn(`Skipped synced ${params.label} "${rawNfc}": ${reason}`)
      params.upsertOutcomes.push({
        domain: params.domain,
        itemId: entry.itemId,
        status: 'failed',
        reason,
      })
      continue
    }
    claimedByCanonical.set(key, rawNfc)
    approvedUpserts.push({ itemId: entry.itemId, rawNfc, sanitized, key, payload: entry.payload })
  }

  // 4. Write approved upserts with per-item I/O error isolation.
  for (const upsert of approvedUpserts) {
    try {
      await mkdir(params.dir, { recursive: true })
      await params.writeFiles(upsert.sanitized, upsert.payload)
      params.onWritten?.(upsert.sanitized)
    } catch (error: unknown) {
      const reason = errorMessage(error)
      params.log?.warn(`Failed to write synced ${params.label} "${upsert.rawNfc}": ${reason}`)
      params.upsertOutcomes.push({
        domain: params.domain,
        itemId: upsert.itemId,
        status: 'failed',
        reason,
      })
    }
  }
}

export interface PendingSyncFileOps {
  commandsDir: string
  rolesDir: string
  workflowsDir: string
  platform?: NodeJS.Platform
  commandRoleUpserts: ReadonlyArray<{ itemId: string; item: PortableCommandRoleItem }>
  workflowUpserts: ReadonlyArray<{
    itemId: string
    item: PortableWorkflowItem
    stem: string
    rawStem?: string
  }>
  commandRoleDeletes: ReadonlyArray<{
    itemId: string
    kind: string
    stem: string
    rawStem?: string
  }>
  workflowFileDeletes: ReadonlyArray<{ itemId: string; stem: string; rawStem?: string }>
  upsertOutcomes: SyncApplyItemOutcome[]
  deleteOutcomes: SyncApplyItemOutcome[]
  workflowDeletes: string[]
  log?: { warn(message: string): void }
}

const stripMarkdownExt = (name: string): string | null =>
  name.endsWith('.md') ? name.slice(0, -3) : null

const stripWorkflowExt = (name: string): string | null =>
  /\.(?:ya?ml|md)$/.test(name) ? name.replace(/\.(?:ya?ml|md)$/, '') : null

/** Writes and deletes synced command, role, and workflow files, isolating per-file I/O errors. */
export async function applySyncFileOps(ops: PendingSyncFileOps): Promise<boolean> {
  const platform = ops.platform ?? process.platform
  let workflowsTouched = false

  const commandUpserts = ops.commandRoleUpserts
    .filter(({ item }) => item.kind !== 'role')
    .map(({ itemId, item }) => ({ itemId, rawStem: item.name, payload: item }))
  const roleUpserts = ops.commandRoleUpserts
    .filter(({ item }) => item.kind === 'role')
    .map(({ itemId, item }) => ({ itemId, rawStem: item.name, payload: item }))
  const commandDeletes = ops.commandRoleDeletes
    .filter(({ kind }) => kind !== 'role')
    .map(({ itemId, stem, rawStem }) => ({
      itemId,
      rawStem: rawStem ?? rawCommandRoleDeleteStem(itemId, stem),
    }))
  const roleDeletes = ops.commandRoleDeletes
    .filter(({ kind }) => kind === 'role')
    .map(({ itemId, stem, rawStem }) => ({
      itemId,
      rawStem: rawStem ?? rawCommandRoleDeleteStem(itemId, stem),
    }))

  await applyDirFileOps({
    dir: ops.commandsDir,
    domain: 'commands-roles',
    label: 'command',
    platform,
    stripExtension: stripMarkdownExt,
    deletes: commandDeletes,
    upserts: commandUpserts,
    removeFiles: (stem) => rm(join(ops.commandsDir, `${stem}.md`), { force: true }),
    writeFiles: (stem, item) =>
      writeFileAtomic(join(ops.commandsDir, `${stem}.md`), item.content, FILE_MODE),
    upsertOutcomes: ops.upsertOutcomes,
    deleteOutcomes: ops.deleteOutcomes,
    log: ops.log,
  })

  await applyDirFileOps({
    dir: ops.rolesDir,
    domain: 'commands-roles',
    label: 'role',
    platform,
    stripExtension: stripMarkdownExt,
    deletes: roleDeletes,
    upserts: roleUpserts,
    removeFiles: (stem) => rm(join(ops.rolesDir, `${stem}.md`), { force: true }),
    writeFiles: (stem, item) =>
      writeFileAtomic(join(ops.rolesDir, `${stem}.md`), item.content, FILE_MODE),
    upsertOutcomes: ops.upsertOutcomes,
    deleteOutcomes: ops.deleteOutcomes,
    log: ops.log,
  })

  await applyDirFileOps({
    dir: ops.workflowsDir,
    domain: 'workflows',
    label: 'workflow',
    platform,
    stripExtension: stripWorkflowExt,
    deletes: ops.workflowFileDeletes.map(({ itemId, rawStem }) => ({
      itemId,
      rawStem: rawStem ?? rawWorkflowDeleteStem(itemId),
    })),
    upserts: ops.workflowUpserts.map(({ itemId, item, stem, rawStem }) => ({
      itemId,
      rawStem: rawStem ?? (item.id || item.name || stem),
      payload: item,
    })),
    removeFiles: async (stem) => {
      const results = await Promise.allSettled([
        rm(join(ops.workflowsDir, `${stem}.yaml`), { force: true }),
        rm(join(ops.workflowsDir, `${stem}.yml`), { force: true }),
        rm(join(ops.workflowsDir, `${stem}.md`), { force: true }),
      ])
      const rejected = results.find(
        (res): res is PromiseRejectedResult => res.status === 'rejected',
      )
      if (rejected) throw rejected.reason
    },
    writeFiles: async (stem, item) => {
      await writeFileAtomic(join(ops.workflowsDir, `${stem}.yaml`), item.content, FILE_MODE)
      // Remove legacy .yml/.md siblings so WorkflowLibrary and sync never see duplicate files.
      await Promise.all([
        rm(join(ops.workflowsDir, `${stem}.yml`), { force: true }).catch(() => {}),
        rm(join(ops.workflowsDir, `${stem}.md`), { force: true }).catch(() => {}),
      ])
    },
    upsertOutcomes: ops.upsertOutcomes,
    deleteOutcomes: ops.deleteOutcomes,
    onDeleted: (stem) => {
      ops.workflowDeletes.push(stem)
      workflowsTouched = true
    },
    onWritten: () => {
      workflowsTouched = true
    },
    log: ops.log,
  })

  return workflowsTouched
}
