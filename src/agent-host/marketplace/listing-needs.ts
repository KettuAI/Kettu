// The oldest Kettu a listing's version installs on, as its own manifest says: a plugin's `kettu`
// range in `plugin.json`, a theme's `minKettuVersion` in `theme.json`, or a workflow's
// `limits.parallel` in `workflow.yaml`. The install refuses an older one by itself; this only lets
// the listing's page say so before.

import Range from 'semver/classes/range'
import gt from 'semver/functions/gt'
import satisfies from 'semver/functions/satisfies'
import valid from 'semver/functions/valid'
import compare from 'semver/functions/compare'
import minVersion from 'semver/ranges/min-version'
import type { PublishKind } from '@shared/market-publish'
import { PLUGIN_NAMESPACE } from '@shared/plugins'
import { workflowYamlMinKettuVersion } from '@shared/workflow-parallel'
import { MANIFEST_FILE } from '../plugins/package'

/** Far more than any manifest; a larger one is left to the install to judge. */
export const NEEDS_FILE_BYTES = 256 * 1024

/** The file of a version that says which Kettu it needs; null for a kind that never says. */
export function needsFile(kind: PublishKind): string | null {
  if (kind === 'agent-plugin') return MANIFEST_FILE
  if (kind === 'theme') return 'theme.json'
  return kind === 'workflow' ? 'workflow.yaml' : null
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

/** The lowest version above `current` the range takes; null when `current` will do or none is. */
function firstAbove(range: string, current: string): string | null {
  if (satisfies(current, range, { includePrerelease: true })) return null
  const lowest = new Range(range).set
    .map((part) => minVersion(part.map((item) => item.value).join(' '))?.version ?? null)
    .filter((version): version is string => version !== null && gt(version, current))
  return lowest.sort(compare)[0] ?? null
}

/** Returns `wanted` when it is a valid semver strictly newer than `current`; null otherwise. */
export function neededVersion(wanted: string | null | undefined, current: string): string | null {
  if (!wanted || !current || !valid(wanted) || !valid(current)) return null
  return gt(wanted, current) ? wanted : null
}

/** The Kettu the manifest asks for when `current` is older; null when it will do or is not said. */
export function neededKettu(kind: PublishKind, manifest: string, current: string): string | null {
  try {
    if (kind === 'workflow') {
      return neededVersion(workflowYamlMinKettuVersion(manifest), current)
    }
    const raw = record(JSON.parse(manifest))
    if (kind === 'theme') {
      const wanted = raw?.minKettuVersion
      return typeof wanted === 'string' ? neededVersion(wanted, current) : null
    }
    const range = record(record(raw?.extensions)?.[PLUGIN_NAMESPACE])?.kettu
    return typeof range === 'string' ? firstAbove(range, current) : null
  } catch {
    return null
  }
}
