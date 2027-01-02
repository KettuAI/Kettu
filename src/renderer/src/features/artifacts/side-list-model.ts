// The side panel's artifact list: which artifacts each scope keeps, and how it groups them.

import {
  artifactModifiedAt,
  compareArtifactsByModifiedAt,
  type ArtifactSummary,
} from '@shared/artifacts'
import {
  dateBucketFor,
  dateBucketId,
  type ArchivedDateBucket,
} from '@renderer/features/settings/archived-model'

/** This session, its project, the computer it runs on, or every computer. */
export type ListScope = 'session' | 'project' | 'computer' | 'all'

export const LIST_SCOPES: readonly ListScope[] = ['session', 'project', 'computer', 'all']

export interface ScopeContext {
  /** The panel's session, null for New session's panel. */
  sessionId: string | null
  /** Artifacts the session's thread wrote, which stay its own after another session changes them. */
  written: ReadonlySet<string>
  /** The project's folder as artifacts name it; null for none. */
  projectPath: string | null
  /** The host the panel's session runs on, null for this computer. */
  hostId: string | null
  hostOf: (id: string) => string | null
}

/** The live artifacts `scope` keeps, the most recently changed first. */
export function scopeArtifacts(
  list: readonly ArtifactSummary[],
  scope: ListScope,
  context: ScopeContext,
): ArtifactSummary[] {
  const seen = new Set<string>()
  const kept = list.filter((artifact) => {
    if (artifact.deletedAt !== null || seen.has(artifact.id)) return false
    seen.add(artifact.id)
    if (scope === 'all') return true
    if (context.hostOf(artifact.id) !== context.hostId) return false
    if (scope === 'computer') return true
    if (scope === 'project')
      return context.projectPath !== null && artifact.project === context.projectPath
    return (
      context.sessionId !== null &&
      (artifact.sessionId === context.sessionId || context.written.has(artifact.id))
    )
  })
  return kept.sort(compareArtifactsByModifiedAt)
}

export interface DayGroup {
  key: string
  bucket: ArchivedDateBucket | null
  artifacts: ArtifactSummary[]
}

/** Artifacts already newest first, under Today, Yesterday, Earlier this week and so on. */
export function dayGroups(list: readonly ArtifactSummary[], now: number): DayGroup[] {
  const groups: DayGroup[] = []
  for (const artifact of list) {
    const modifiedAt = artifactModifiedAt(artifact)
    const bucket = modifiedAt !== null ? dateBucketFor(modifiedAt, now) : null
    const key = bucket !== null ? dateBucketId(bucket) : 'unknown'
    const last = groups.at(-1)
    if (last?.key === key) last.artifacts.push(artifact)
    else groups.push({ key, bucket, artifacts: [artifact] })
  }
  return groups
}

/** The pinned ones in the user's order, by where `pinOf` says each is, and the others as they were. */
export function splitPinned(
  list: readonly ArtifactSummary[],
  pinOf: (artifact: ArtifactSummary) => number | undefined,
): { pinned: ArtifactSummary[]; rest: ArtifactSummary[] } {
  const pins = new Map<ArtifactSummary, number>()
  const rest: ArtifactSummary[] = []
  for (const artifact of list) {
    const pin = pinOf(artifact)
    if (pin === undefined) rest.push(artifact)
    else pins.set(artifact, pin)
  }
  return { pinned: [...pins.keys()].sort((a, b) => pins.get(a)! - pins.get(b)!), rest }
}

export interface HostGroup {
  hostId: string | null
  artifacts: ArtifactSummary[]
}

/** Artifacts already newest first, one group per host in `hosts` order, empty hosts left out. */
export function hostGroups(
  list: readonly ArtifactSummary[],
  hosts: readonly (string | null)[],
  hostOf: (id: string) => string | null,
): HostGroup[] {
  const byHost = new Map<string | null, ArtifactSummary[]>()
  for (const artifact of list) {
    const hostId = hostOf(artifact.id)
    const mine = byHost.get(hostId)
    if (mine) mine.push(artifact)
    else byHost.set(hostId, [artifact])
  }
  const order = [...hosts, ...[...byHost.keys()].filter((hostId) => !hosts.includes(hostId))]
  return order.flatMap((hostId) => {
    const artifacts = byHost.get(hostId)
    return artifacts ? [{ hostId, artifacts }] : []
  })
}
