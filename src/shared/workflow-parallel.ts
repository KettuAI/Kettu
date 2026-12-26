// Compatibility helpers for workflow `limits.parallel` (introduced in Kettu 0.1.109):
// detects whether raw YAML sets `limits.parallel`, computes the minimum Kettu version needed for
// sharing/publishing, and strips `limits.parallel` cleanly when saving to an older computer.

import { isMap, isScalar, parseDocument, type YAMLMap } from 'yaml'
import {
  MAX_TASK_STEPS,
  MAX_WORKFLOW_PARALLEL,
  WORKFLOW_FORMAT_V2,
  WORKFLOW_PARALLEL_SINCE,
  hostSupportsWorkflowParallel,
  workflowParallelMinKettuVersion,
  type Workflow,
} from './workflow'

const STRINGIFY_OPTS = { lineWidth: 0 } as const

function pairOf(map: YAMLMap, key: string) {
  return map.items.find((pair) => isScalar(pair.key) && String(pair.key.value) === key)
}

function parseV2Root(raw: string) {
  try {
    const doc = parseDocument(raw, {
      schema: 'core',
      customTags: [],
      uniqueKeys: true,
      stringKeys: true,
      prettyErrors: false,
      logLevel: 'silent',
    })
    if (doc.errors.length > 0 || !isMap(doc.contents)) return null
    const fmt = pairOf(doc.contents, 'format')
    if (!fmt || !isScalar(fmt.value) || fmt.value.value !== WORKFLOW_FORMAT_V2) return null
    return { doc, root: doc.contents }
  } catch {
    return null
  }
}

/** Inspects whether raw workflow YAML contains a `limits.parallel` key, and its integer value if any. */
export function workflowYamlParallelLimit(raw: string): { present: boolean; value: number | null } {
  const parsed = parseV2Root(raw)
  if (!parsed) return { present: false, value: null }
  const limitsPair = pairOf(parsed.root, 'limits')
  if (!limitsPair || !isMap(limitsPair.value)) return { present: false, value: null }
  const parallelPair = pairOf(limitsPair.value, 'parallel')
  if (!parallelPair) return { present: false, value: null }
  const val = isScalar(parallelPair.value) ? parallelPair.value.value : null
  return {
    present: true,
    value: typeof val === 'number' && Number.isInteger(val) ? val : null,
  }
}

/** Minimum Kettu version required by raw workflow YAML (`0.1.109` when `limits.parallel` is set), or null. */
export function workflowYamlMinKettuVersion(raw: string): string | null {
  return workflowYamlParallelLimit(raw).present ? WORKFLOW_PARALLEL_SINCE : null
}

export interface WorkflowShareNotice {
  minKettuVersion: string
}

/**
 * Computes the minimum-version notice to show before sharing a workflow (YAML or Marketplace link);
 * null when the workflow does not require a newer Kettu version.
 */
export function workflowShareNotice(
  source: string | Pick<Workflow, 'parallel'> | null | undefined,
  listingMinKettuVersion?: string | null,
): WorkflowShareNotice | null {
  const minKettuVersion =
    listingMinKettuVersion ??
    (typeof source === 'string'
      ? workflowYamlMinKettuVersion(source)
      : workflowParallelMinKettuVersion(source))
  return minKettuVersion ? { minKettuVersion } : null
}

export interface HostWorkflowParallelNotice {
  hostVersion: string
  fallbackParallel: typeof MAX_TASK_STEPS
}

export interface HostWorkflowYamlResult {
  text: string
  /** True when `limits.parallel` was removed because the target computer predates 0.1.109. */
  strippedParallel: boolean
  /** True when `limits.parallel` is invalid, so stripping was skipped to preserve validation errors. */
  invalidParallel: boolean
  previousParallel: number | null
  /** Non-null when the user must be told the older computer runs 3 steps at a time. */
  notice: HostWorkflowParallelNotice | null
}

/**
 * Strips `limits.parallel` (pruning an empty `limits` map) when saving a workflow to a computer
 * running a Kettu version older than `WORKFLOW_PARALLEL_SINCE`, whose parser rejects unknown keys
 * inside `limits`. Invalid values are left untouched so validation reports them first.
 */
export function prepareWorkflowYamlForHost(
  raw: string,
  hostVersion: string | null | undefined,
): HostWorkflowYamlResult {
  const unchanged: HostWorkflowYamlResult = {
    text: raw,
    strippedParallel: false,
    invalidParallel: false,
    previousParallel: null,
    notice: null,
  }
  if (hostSupportsWorkflowParallel(hostVersion)) return unchanged
  const parsed = parseV2Root(raw)
  if (!parsed) return unchanged
  const limitsPair = pairOf(parsed.root, 'limits')
  if (!limitsPair || !isMap(limitsPair.value)) return unchanged
  const parallelPair = pairOf(limitsPair.value, 'parallel')
  if (!parallelPair) return unchanged
  const isEmptyValue =
    parallelPair.value === null ||
    parallelPair.value === undefined ||
    (isScalar(parallelPair.value) &&
      (parallelPair.value.value === null || parallelPair.value.value === undefined))
  const rawVal = isScalar(parallelPair.value) ? parallelPair.value.value : undefined
  const isValidInt =
    typeof rawVal === 'number' &&
    Number.isInteger(rawVal) &&
    rawVal >= 1 &&
    rawVal <= MAX_WORKFLOW_PARALLEL
  if (!isEmptyValue && !isValidInt) {
    return { ...unchanged, invalidParallel: true }
  }
  const previousParallel = isValidInt ? rawVal : null
  limitsPair.value.delete('parallel')
  if (limitsPair.value.items.length === 0) parsed.root.delete('limits')
  return {
    text: parsed.doc.toString(STRINGIFY_OPTS),
    strippedParallel: true,
    invalidParallel: false,
    previousParallel,
    notice: { hostVersion: hostVersion ?? '', fallbackParallel: MAX_TASK_STEPS },
  }
}
