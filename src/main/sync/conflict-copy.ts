// What keeping both versions of a conflict leaves, and which conflicts can keep both.

import { decodeSyncItemId, type SyncConflictCopy } from '@shared/config-sync'
import { MAX_SESSION_TITLE_CONSTRAINTS_CHARS } from '@shared/settings'
import type { PortableCommandRoleItem, PortableWorkflowItem } from './provider'
import { joinTexts } from './settings-merge'

const SAFE_CONFLICT_STEM_RE = /^[a-zA-Z0-9._-]+$/
const MAX_CONFLICT_STEM_LEN = 120

function sanitizeConflictStem(value: string): string {
  const cleaned = value
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^\.+/, '')
  return cleaned.length > 0 && SAFE_CONFLICT_STEM_RE.test(cleaned)
    ? cleaned.slice(0, MAX_CONFLICT_STEM_LEN)
    : 'item'
}

function makeDistinctConflictStem(base: string, suffix: string, logicalStem: string): string {
  const maxBaseLen = Math.max(1, MAX_CONFLICT_STEM_LEN - suffix.length - 1)
  let candidate = `${base.slice(0, maxBaseLen)}-${suffix}`
  let attempt = 2
  while (candidate.toLowerCase() === logicalStem.toLowerCase()) {
    const tag = `-${attempt}-${suffix}`
    candidate = `${base.slice(0, Math.max(1, MAX_CONFLICT_STEM_LEN - tag.length))}${tag}`
    attempt += 1
  }
  return candidate
}

/** What keeping both versions adds: the cloud's one under a name of its own. */
export function buildConflictBothCopy(
  domain: 'commands-roles' | 'workflows',
  itemId: string,
  remoteValue: unknown,
  remoteDeviceLabel: string,
): { itemId: string; value: PortableCommandRoleItem | PortableWorkflowItem } | null {
  const logicalItemId = decodeSyncItemId(itemId) ?? itemId
  const suffix = sanitizeConflictStem(`conflict-${remoteDeviceLabel || 'remote'}`).slice(0, 32)
  if (domain === 'commands-roles') {
    const item = remoteValue as Partial<PortableCommandRoleItem> | null
    if (!item || typeof item.content !== 'string') return null
    const kind: 'command' | 'role' =
      item.kind === 'role' || (!item.kind && logicalItemId.startsWith('role:')) ? 'role' : 'command'
    const logicalStem = logicalItemId.replace(/^(?:command|role):/, '')
    const base = sanitizeConflictStem(item.name || logicalStem)
    const copyStem = makeDistinctConflictStem(base, suffix, logicalStem)
    return {
      itemId: `${kind}:${copyStem}`,
      value: {
        id: copyStem,
        kind,
        name: copyStem,
        content: item.content,
      },
    }
  }
  const wf = remoteValue as Partial<PortableWorkflowItem> | null
  if (!wf || typeof wf.content !== 'string') return null
  const base = sanitizeConflictStem(wf.id || wf.name || logicalItemId)
  const copyStem = makeDistinctConflictStem(base, suffix, logicalItemId)
  return {
    itemId: copyStem,
    value: {
      id: copyStem,
      name: copyStem,
      description: typeof wf.description === 'string' ? wf.description : '',
      format: typeof wf.format === 'number' && Number.isFinite(wf.format) ? wf.format : 1,
      content: wf.content,
      ...(wf.source ? { source: structuredClone(wf.source) } : {}),
      ...(wf.defaultStepAgent ? { defaultStepAgent: structuredClone(wf.defaultStepAgent) } : {}),
    },
  }
}

/**
 * Whether keeping both leaves both versions: the cloud's one in a file of its own, or the texts of
 * a setting joined. Any other item has one version, and so has one that was deleted on one side.
 */
export function canKeepBoth({
  domain,
  itemId,
  entry,
  localValue,
  remoteValue,
}: Pick<SyncConflictCopy, 'domain' | 'itemId' | 'entry' | 'localValue' | 'remoteValue'>): boolean {
  if (localValue === null || localValue === undefined) return false
  if (domain === 'settings') {
    return (
      !entry?.length &&
      joinTexts(localValue, remoteValue, MAX_SESSION_TITLE_CONSTRAINTS_CHARS) !== null
    )
  }
  if (domain !== 'workflows' && domain !== 'commands-roles') return false
  return buildConflictBothCopy(domain, itemId, remoteValue, '') !== null
}
