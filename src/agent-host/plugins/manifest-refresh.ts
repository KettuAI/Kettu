// Re-parsing installed plugins' unpacked packages after a Kettu version change, plus the shared
// privilege-comparison and held-update helpers used by both remote updates and local refreshes.

import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { PluginContents, PluginHeldServer, PluginHeldUpdate } from '@shared/plugins'
import type { ListEdit } from '@shared/settings'
import { HostError } from '../errors'
import { t } from '../i18n'
import { logText } from '../localized-error'
import type { LogFn } from '../storage'
import {
  ACCESS_DIGESTS_VERSION,
  addedAccess,
  computePackageAccessDigests,
  upgradeLegacyAccessDigests,
  type AddedAccess,
} from './access'
import { addedAllowances } from './allowances'
import { recheckApproval } from './controls'
import { readPackage, readPackageFolder, type PluginPackage } from './package'
import { fingerprintOf } from './recall-hold'
import type { KeptProgram, PluginAccessDigests, PluginRecord } from './store'
import { updateSendsOf } from './update-channels'

/** Revision token for a held manifest re-parse of an already-installed local version folder. */
export function localManifestRevision(dir: string, appVersion: string): string {
  return `local:${dir}:${appVersion}`
}

/** Whether a diff introduces or alters any privileged plugin capability. */
export function hasAddedAccess(added: AddedAccess): boolean {
  return (
    added.script ||
    added.permissions.length > 0 ||
    added.servers.length > 0 ||
    added.native ||
    added.allows !== undefined
  )
}

/** Whether `added` includes any capability not already shown and approved in `shown`. */
export function isUnapprovedAccess(added: AddedAccess, shown: PluginHeldUpdate | null): boolean {
  const serverApproved = (srv: PluginHeldServer): boolean => {
    const prev = (shown?.servers ?? []).find((item) => item.name === srv.name)
    return (
      prev !== undefined &&
      prev.type === srv.type &&
      prev.runs === srv.runs &&
      prev.change === srv.change &&
      prev.digest !== undefined &&
      prev.digest === srv.digest
    )
  }
  const nativeApproved =
    !added.native ||
    (shown?.native === true &&
      shown.nativeDigest !== undefined &&
      shown.nativeDigest === added.nativeDigest)
  return (
    shown === null ||
    (added.script && !shown.script) ||
    added.permissions.some((item) => !shown.permissions.includes(item)) ||
    added.servers.some((srv) => !serverApproved(srv)) ||
    !nativeApproved ||
    addedAllowances(shown.allows ?? [], added.allows ?? []).length > 0
  )
}

/** Builds a persisted held-update descriptor, preserving `foundAt` for an unchanged hold. */
export function buildHeldUpdate(params: {
  contents: PluginContents
  revision: string
  added: AddedAccess
  shown: PluginHeldUpdate | null
  now: number
  local?: true
}): PluginHeldUpdate {
  const { contents, revision, added, shown, now, local } = params
  const sameShown =
    shown?.revision === revision && (local === true ? shown.local === true : !shown.local)
  return {
    version: contents.version,
    revision,
    ...(local ? { local: true as const } : {}),
    script: added.script,
    permissions: added.permissions,
    declared: [...contents.permissions],
    ...(added.servers.length > 0 ? { servers: added.servers } : {}),
    ...(added.native ? { native: true } : {}),
    ...(added.native && added.nativeDigest ? { nativeDigest: added.nativeDigest } : {}),
    ...(added.allows ? { allows: added.allows } : {}),
    ...updateSendsOf(contents),
    foundAt: sameShown ? shown!.foundAt : now,
  }
}

/**
 * Baseline digests for legacy records saved before `accessDigests` existed: preserves existing
 * declared servers and `native: true` while still flagging newly added servers, type/runs changes,
 * or newly introduced native declarations/binaries.
 */
export function legacyBaselineDigests(
  contents: PluginContents,
  after: PluginAccessDigests,
): PluginAccessDigests {
  const servers: Record<string, string> = {}
  for (const prev of contents.servers) {
    const digest = after.servers[prev.name]
    if (digest !== undefined) servers[prev.name] = digest
  }
  return {
    version: ACCESS_DIGESTS_VERSION,
    servers,
    native: contents.native === true ? after.native : null,
  }
}

export interface LocalManifestEvaluation {
  pkg: PluginPackage
  afterDigests: PluginAccessDigests
  added: AddedAccess
  revision: string
}

/** Reads an already-unpacked version folder and diffs its privileges against `record.contents`. */
export async function evaluateLocalManifest(
  record: PluginRecord,
  packageDir: string,
  appVersion: string,
): Promise<LocalManifestEvaluation> {
  const files = await readPackageFolder(packageDir)
  const pkg = readPackage(files, appVersion)
  const afterDigests = computePackageAccessDigests(pkg)
  const beforeDigests =
    record.accessDigests === undefined
      ? legacyBaselineDigests(record.contents, afterDigests)
      : record.accessDigests.version === ACCESS_DIGESTS_VERSION
        ? record.accessDigests
        : upgradeLegacyAccessDigests(record.accessDigests, pkg, afterDigests)
  const added = addedAccess(record.contents, pkg.contents, {
    before: beforeDigests,
    after: afterDigests,
  })
  return { pkg, afterDigests, added, revision: localManifestRevision(record.dir, appVersion) }
}

/**
 * Re-parses installed plugins' unpacked packages once after Kettu's version changes so fields
 * ignored by an older Kettu take effect. Any re-parse that adds or widens privileged access is
 * held through the normal update confirmation flow instead of taking effect silently.
 */
export async function refreshStaleManifests(
  records: readonly PluginRecord[],
  deps: {
    appVersion: string
    packageDir: (record: PluginRecord) => string
    now: () => number
    touch: (record: PluginRecord) => void
    log: LogFn
  },
): Promise<boolean> {
  let changed = false
  for (const record of records) {
    if (record.parsedAppVersion === deps.appVersion) continue
    let evaluated: LocalManifestEvaluation
    try {
      evaluated = await evaluateLocalManifest(record, deps.packageDir(record), deps.appVersion)
    } catch (error) {
      deps.log('warn', `Could not re-parse manifest for plugin ${record.id}: ${logText(error)}`)
      continue
    }
    const { pkg, afterDigests, added, revision } = evaluated
    if (hasAddedAccess(added)) {
      if (record.declined === revision) continue
      if (record.skippedUpdate?.revision !== revision) record.skippedUpdate = null
      record.held = buildHeldUpdate({
        contents: pkg.contents,
        revision,
        added,
        shown: record.held,
        now: deps.now(),
        local: true,
      })
      record.availableUpdate = null
      changed = true
      continue
    }
    const oldPermissions = record.contents.permissions
    const contentsChanged = JSON.stringify(record.contents) !== JSON.stringify(pkg.contents)
    record.contents = pkg.contents
    record.accessDigests = afterDigests
    record.fingerprint = fingerprintOf(pkg.files)
    record.parsedAppVersion = deps.appVersion
    for (const channel of Object.keys(record.channelKinds)) {
      if (!(pkg.contents.channels ?? []).some((item) => item.id === channel)) {
        delete record.channelKinds[channel]
      }
    }
    record.skipped = record.skipped.filter((item) =>
      pkg.contents.skills.some((skill) => skill.name === item.name),
    )
    recheckApproval(record, oldPermissions)
    if (record.held?.local) record.held = null
    if (contentsChanged) deps.touch(record)
    changed = true
  }
  return changed
}

/** Snapshot of mutable record fields and settings items needed to roll back a failed local refresh. */
export interface LocalRefreshSnapshot {
  contents: PluginContents
  wasOn: string[]
  channelKinds: PluginRecord['channelKinds']
  added?: PluginRecord['added']
  skills: Map<string, MarketSkill>
  servers: Map<string, MarketServer>
}

/** Applies a locally re-parsed manifest once the user confirmed its added privileges. */
export async function applyLocalManifestRefresh(
  record: PluginRecord,
  deps: {
    appVersion: string
    packageDir: string
    now: () => number
    save: () => void
    touch: (record: PluginRecord) => void
    log: LogFn
    recalls: {
      refuse: (
        pkg: { source: PluginRecord['source']; revision: string | null; pkg: PluginPackage },
        accepted?: readonly string[],
      ) => Promise<void>
      settle: (record: PluginRecord) => Promise<unknown>
    }
    takeProgram: (contents: PluginContents) => Promise<KeptProgram | null>
    dropPrograms: (left: readonly (KeptProgram | null | undefined)[]) => Promise<void>
    snapshot: () => Promise<LocalRefreshSnapshot>
    apply: (pkg: PluginPackage) => Promise<void>
    editSettings: (edit: {
      skills?: ListEdit<MarketSkill>
      servers?: ListEdit<MarketServer>
    }) => Promise<void>
  },
): Promise<void> {
  const { pkg, added, revision } = await evaluateLocalManifest(
    record,
    deps.packageDir,
    deps.appVersion,
  )
  if (hasAddedAccess(added) && isUnapprovedAccess(added, record.held)) {
    record.held = buildHeldUpdate({
      contents: pkg.contents,
      revision,
      added,
      shown: record.held,
      now: deps.now(),
      local: true,
    })
    record.availableUpdate = null
    deps.save()
    throw new HostError('conflict', t('plugins.updateChanged'))
  }
  await deps.recalls.refuse(
    { source: record.source, revision: record.revision, pkg },
    record.recallsAccepted,
  )
  const had = [record.program, record.previous?.program]
  const program = await deps.takeProgram(pkg.contents)
  const was = await deps.snapshot()
  const before = {
    accessDigests: record.accessDigests,
    fingerprint: record.fingerprint,
    parsedAppVersion: record.parsedAppVersion,
    kept: {
      skills: [...record.kept.skills],
      servers: [...record.kept.servers],
      workflows: [...record.kept.workflows],
    },
    skipped: record.skipped.map((item) => ({ ...item })),
  }
  try {
    await deps.apply(pkg)
  } catch (error) {
    const extraSkills = record.kept.skills.filter((id) => !before.kept.skills.includes(id))
    const extraServers = record.kept.servers.filter((id) => !before.kept.servers.includes(id))
    Object.assign(record, before, {
      contents: was.contents,
      wasOn: was.wasOn,
      channelKinds: was.channelKinds,
      added: was.added,
    })
    try {
      await deps.editSettings({
        skills: { remove: extraSkills, put: [...was.skills.values()] },
        servers: { remove: extraServers, put: [...was.servers.values()] },
      })
    } catch (restoreError) {
      deps.log('warn', `Could not restore items of ${record.id}: ${logText(restoreError)}`)
    }
    await deps.dropPrograms([program])
    throw error
  }
  recheckApproval(record, was.contents.permissions)
  record.program = program ?? undefined
  record.held = null
  record.availableUpdate = null
  record.declined = null
  record.skippedUpdate = null
  deps.touch(record)
  await deps.recalls.settle(record)
  await deps.dropPrograms(had)
}
