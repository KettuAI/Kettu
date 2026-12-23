// Reads the Marketplace's list of recalls and finds the ones that name a package. Pure, and the same
// for the plugins of the agent host and the native ones.

import satisfies from 'semver/functions/satisfies'
import valid from 'semver/functions/valid'
import validRange from 'semver/ranges/valid'
import {
  FINGERPRINT,
  repositoryAddress,
  type PluginRecall,
  type PluginRecallList,
  type PluginRecallNotice,
  type PluginRecallText,
} from '@shared/plugin-recalls'

const ID = /^[\w.:-]{1,200}$/
export const isRecallId = (value: string): boolean => ID.test(value)
const LISTING = /^[a-z0-9][a-z0-9.-]{0,199}$/i
const RANGE_CHARS = 1_000
const TEXT_CHARS = 2_000

/** What names an installed package, or one about to be installed. */
export interface RecallSubject {
  /** Its listing's id, or a native plugin's own. */
  listingId: string | null
  version: string | null
  /** The repository it was installed from, however its address was written. */
  repository: string | null
  fingerprint: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOf(value: unknown): PluginRecallText | null {
  if (!isRecord(value)) return null
  const read = (text: unknown): string | null =>
    typeof text === 'string' && text.trim() !== '' ? text.trim().slice(0, TEXT_CHARS) : null
  const en = read(value.en)
  const zh = read(value['zh-CN'])
  // One language is better than no reason at all.
  if (en === null && zh === null) return null
  return { en: en ?? zh!, 'zh-CN': zh ?? en! }
}

/** One recall, or null when it does not read: a part that narrows it must never be ignored. */
function recallOf(value: Record<string, unknown>, id: string): PluginRecall | null {
  const reason = textOf(value.reason)
  if (!reason || typeof value.recalledAt !== 'number') return null
  const { listingId, versions, repository, fingerprints } = value
  if (listingId !== undefined && (typeof listingId !== 'string' || !LISTING.test(listingId))) {
    return null
  }
  if (
    versions !== undefined &&
    (typeof versions !== 'string' || versions.length > RANGE_CHARS || validRange(versions) === null)
  ) {
    return null
  }
  const address = typeof repository === 'string' ? repositoryAddress(repository) : null
  if (repository !== undefined && address === null) return null
  if (
    fingerprints !== undefined &&
    (!Array.isArray(fingerprints) ||
      !fingerprints.every((item) => typeof item === 'string' && FINGERPRINT.test(item)))
  ) {
    return null
  }
  if (listingId === undefined && address === null && !fingerprints?.length) return null
  const advice = textOf(value.advice)
  return {
    id,
    ...(listingId !== undefined ? { listingId } : {}),
    ...(versions !== undefined ? { versions } : {}),
    ...(address !== null ? { repository: address } : {}),
    ...(fingerprints?.length ? { fingerprints: fingerprints as string[] } : {}),
    reason,
    ...(advice ? { advice } : {}),
    recalledAt: value.recalledAt,
  }
}

/**
 * The list as the service or the disk gives it, or null when it is not one. An entry that does not
 * read stays as `last` had it: one bad entry must neither lose the others nor count as withdrawn.
 */
export function readRecallList(
  value: unknown,
  last: PluginRecallList | null = null,
): PluginRecallList | null {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.recalls)) return null
  const recalls = new Map<string, PluginRecall>()
  for (const raw of value.recalls as unknown[]) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || !ID.test(raw.id)) continue
    const { id } = raw
    const recall = recallOf(raw, id) ?? last?.recalls.find((kept) => kept.id === id)
    if (recall) recalls.set(id, recall)
  }
  return {
    version: 1,
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
    recalls: [...recalls.values()],
  }
}

/**
 * Whether a recall names a package. Its versions narrow the listing or repository it names; a
 * fingerprint is one package already. A version that does not read counts as covered.
 */
export function recalls(recall: PluginRecall, subject: RecallSubject): boolean {
  if (subject.fingerprint !== null && recall.fingerprints?.includes(subject.fingerprint)) {
    return true
  }
  const repository = subject.repository === null ? null : repositoryAddress(subject.repository)
  const named =
    (recall.listingId !== undefined && recall.listingId === subject.listingId) ||
    (recall.repository !== undefined && recall.repository === repository)
  if (!named) return false
  if (recall.versions === undefined) return true
  if (subject.version === null || valid(subject.version) === null) return true
  return satisfies(subject.version, recall.versions, { includePrerelease: true })
}

/** The recalls that name a package, the oldest first, so the one shown stays the same. */
export function recallsOf(list: PluginRecallList | null, subject: RecallSubject): PluginRecall[] {
  return (list?.recalls ?? [])
    .filter((recall) => recalls(recall, subject))
    .sort((a, b) => a.recalledAt - b.recalledAt || a.id.localeCompare(b.id))
}

/** The first recall that names a package and that the user has not said yes to. */
export function openRecall(
  list: PluginRecallList | null,
  subject: RecallSubject,
  accepted: readonly string[],
): PluginRecall | null {
  return recallsOf(list, subject).find((recall) => !accepted.includes(recall.id)) ?? null
}

export function recallNotice(recall: PluginRecallNotice): PluginRecallNotice {
  return {
    id: recall.id,
    reason: recall.reason,
    ...(recall.advice ? { advice: recall.advice } : {}),
    recalledAt: recall.recalledAt,
  }
}

/** What a recall did to an installed plugin, as its record keeps it. */
export interface HeldRecall extends PluginRecallNotice {
  /** Whether the plugin was on, and is again once the recall is withdrawn. */
  wasEnabled: boolean
}

/** A record's recall as the disk gives it; null without one that reads. */
export function heldRecallOf(value: unknown): HeldRecall | null {
  if (!isRecord(value) || typeof value.id !== 'string' || !ID.test(value.id)) return null
  const reason = textOf(value.reason)
  if (!reason || typeof value.recalledAt !== 'number') return null
  const advice = textOf(value.advice)
  return {
    id: value.id,
    reason,
    ...(advice ? { advice } : {}),
    recalledAt: value.recalledAt,
    wasEnabled: value.wasEnabled === true,
  }
}

export function acceptedRecallsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && isRecallId(id)))]
}
