// Pure logic for harness lag and drift detection: out-of-range lookahead, ACP Registry drift
// classification, advisory failure tracking, and stable issue title/deduplication rules.
// Kept free of network, filesystem, and process I/O so it is fast and deterministic to test.

import satisfies from 'semver/functions/satisfies.js'
import valid from 'semver/functions/valid.js'
import gtr from 'semver/ranges/gtr.js'

/** The ACP Registry quarantine list, maintained in the registry's repository. */
export const QUARANTINE_RAW_URL =
  'https://raw.githubusercontent.com/agentclientprotocol/registry/main/quarantine.json'
/** GitHub REST API fallback for reading quarantine.json as raw text. */
export const QUARANTINE_API_URL =
  'https://api.github.com/repos/agentclientprotocol/registry/contents/quarantine.json'

/** Days an npm release must lead the ACP Registry before registry-lag is reported. */
export const DEFAULT_LAG_DAYS = 7

/** Registry ids intentionally omitted from Kettu's catalog (legacy entries and aliases). */
export const DEFAULT_IGNORED_REGISTRY_IDS = ['kimi', 'opencode-v2']

/** Catalog harness ids explicitly exempted from distribution-drift checks. */
export const DEFAULT_IGNORED_DISTRIBUTION_DRIFT_IDS = []

/** Protocols where Kettu intentionally drives the harness outside the ACP Registry. */
const DIRECT_PROTOCOLS = new Set([
  'claude-sdk',
  'codex-app-server',
  'pi-rpc',
  'dsh-sdk',
  'zcode-cli',
])

const SEMVER_OPTIONS = { includePrerelease: true }
const INTERNAL_DEV_VERSION = /^0\.0\.0(?:-|\+|$)/
const STABLE_SEMVER = /^\d+\.\d+\.\d+$/
const NPM_PACKAGE_SPEC = /^((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*)(?:@.+)?$/
const UVX_PACKAGE_SPEC = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:(?:==|@).+)?$/
const GITHUB_REPO_URL =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/|$)/i
const TRAILING_SEMVER = /(?:^|[-_/vV])(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/

const PLATFORMS_FOR_ARCHIVE_CHECK = [
  ['darwin', 'arm64'],
  ['darwin', 'x64'],
  ['linux', 'x64'],
  ['win32', 'x64'],
]

const DRIFT_KIND_ORDER = {
  'new-in-registry': 0,
  'distribution-drift': 1,
  'quarantined-lag': 2,
  'registry-lag': 3,
}

/** Whether a version is a 0.0.0* internal stage/dev build or not a valid semver version. */
export function isInternalDevVersion(version) {
  if (typeof version !== 'string') return true
  const trimmed = version.trim()
  if (!trimmed || INTERNAL_DEV_VERSION.test(trimmed)) return true
  return valid(trimmed) === null
}

/** Normalizes a harness display name for fallback matching when registryId differs. */
export function normalizeAgentName(name) {
  if (typeof name !== 'string') return ''
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** Extracts the bare package name from a Registry `npx.package` or `uvx.package` spec. */
export function parseRegistryPackage(spec, kind = 'npx') {
  if (typeof spec !== 'string') return null
  const pattern = kind === 'uvx' ? UVX_PACKAGE_SPEC : NPM_PACKAGE_SPEC
  const match = pattern.exec(spec.trim())
  return match ? match[1] : null
}

/** Extracts `{ owner, repo, slug }` from a GitHub repository or release URL. */
export function extractGitHubRepo(url) {
  if (typeof url !== 'string') return null
  const match = GITHUB_REPO_URL.exec(url.trim())
  if (!match) return null
  const [, owner, repo] = match
  return { owner, repo, slug: `${owner}/${repo}` }
}

/** Normalizes a release tag such as `v0.195.0` or `cli-v1.2.3` into a semver string. */
export function normalizeReleaseTag(tag) {
  if (typeof tag !== 'string') return null
  const trimmed = tag.trim()
  if (!trimmed) return null
  const stripped = trimmed.replace(/^[vV]/, '')
  if (valid(stripped)) return stripped
  const trailing = TRAILING_SEMVER.exec(trimmed)
  if (trailing && valid(trailing[1])) return trailing[1]
  return null
}

/**
 * Whether Kettu intentionally runs a direct CLI or non-ACP protocol for this harness instead of
 * following the ACP Registry distribution.
 */
export function isDirectManagedHarness(def) {
  return (
    Boolean(def?.cli) || (typeof def?.protocol === 'string' && DIRECT_PROTOCOLS.has(def.protocol))
  )
}

/**
 * Harnesses whose catalog launch pins a vendor npm package with an `updates` ceiling range
 * (e.g. `claude-code`, `deepseek`).
 */
export function outOfRangeCandidates(catalog) {
  return catalog.filter(
    (def) =>
      def?.launch?.kind === 'package' &&
      def.launch.fromVendor === true &&
      typeof def.launch.updates === 'string' &&
      def.launch.updates.trim() !== '',
  )
}

/**
 * Evaluates whether a vendor package's npm `dist-tags.latest` has advanced past the catalog's
 * `launch.updates` ceiling. Ignores `0.0.0-*` internal builds and versions below the range.
 */
export function evaluateOutOfRange(def, npmInfo) {
  if (!def || def.launch?.kind !== 'package' || typeof def.launch.updates !== 'string') return null
  const latest = typeof npmInfo?.latest === 'string' ? npmInfo.latest.trim() : null
  if (!latest || isInternalDevVersion(latest)) return null
  const range = def.launch.updates
  if (satisfies(latest, range, SEMVER_OPTIONS)) return null
  if (!gtr(latest, range, SEMVER_OPTIONS)) return null
  return {
    harness: def.id,
    name: def.name,
    package: def.launch.package,
    range,
    latest,
    publishedAt: npmInfo?.publishedAt ?? null,
  }
}

/**
 * Matches catalog definitions against ACP Registry agents by `registryId` first, then falls back
 * to a unique normalized display-name match for unmatched non-direct harnesses (catching entries
 * whose Registry id changed or was chosen after Kettu added them, such as `muse` vs `muse-code`).
 */
export function resolveRegistryMatches(catalog, registryAgents) {
  const byCatalogId = new Map()
  const matchedRegistryIds = new Set()

  for (const def of catalog) {
    const agent = registryAgents.get(def.registryId)
    if (agent) {
      byCatalogId.set(def.id, { agent, matchedBy: 'registryId' })
      matchedRegistryIds.add(agent.id)
    }
  }

  const unmatchedByName = new Map()
  for (const [id, agent] of registryAgents) {
    if (matchedRegistryIds.has(id)) continue
    const key = normalizeAgentName(agent?.name)
    if (!key) continue
    const list = unmatchedByName.get(key) ?? []
    list.push(agent)
    unmatchedByName.set(key, list)
  }

  const unmatchedDefsByName = new Map()
  for (const def of catalog) {
    if (byCatalogId.has(def.id) || isDirectManagedHarness(def)) continue
    const key = normalizeAgentName(def.name)
    if (!key) continue
    const list = unmatchedDefsByName.get(key) ?? []
    list.push(def)
    unmatchedDefsByName.set(key, list)
  }

  for (const [key, defs] of unmatchedDefsByName) {
    if (defs.length !== 1) continue
    const agents = unmatchedByName.get(key)
    if (!agents || agents.length !== 1) continue
    const [def] = defs
    const [agent] = agents
    byCatalogId.set(def.id, { agent, matchedBy: 'name' })
    matchedRegistryIds.add(agent.id)
  }

  return { byCatalogId, matchedRegistryIds }
}

/** Resolves the npm package associated with a Registry-following harness, if any. */
export function registryNpmPackageOf(def, regAgent) {
  if (def.launch?.kind === 'package') return def.launch.package
  const fromRegistry = parseRegistryPackage(regAgent?.distribution?.npx?.package, 'npx')
  if (fromRegistry) return fromRegistry
  return def.installs?.npm ?? null
}

/** Resolves the PyPI package associated with a Registry-following uvx harness, if any. */
export function registryUvxPackageOf(def, regAgent) {
  if (def.launch?.kind === 'uvx') return def.launch.package
  return parseRegistryPackage(regAgent?.distribution?.uvx?.package, 'uvx')
}

/** Resolves the GitHub `{ owner, repo, slug }` for a Registry-following binary harness, if any. */
export function registryGitHubRepoOf(def, regAgent) {
  const candidates = [regAgent?.repository, def.install?.url]
  const binary = regAgent?.distribution?.binary
  if (binary && typeof binary === 'object') {
    for (const target of Object.values(binary)) {
      if (typeof target?.archive === 'string') candidates.push(target.archive)
    }
  }
  for (const url of candidates) {
    const repo = extractGitHubRepo(url)
    if (repo) return repo
  }
  return null
}

/**
 * Finds the earliest stable semver version strictly newer than `registryVersion` (up to
 * `latestVersion`) in npm's `time` map, so fast-releasing packages that publish every few days
 * still accurately report how long the Registry has been lagging behind upstream.
 */
export function earliestNewerStablePublish(
  registryVersion,
  latestVersion,
  timeMap,
  compareVersions,
) {
  let earliest = null
  if (timeMap && typeof timeMap === 'object') {
    for (const [version, publishedAt] of Object.entries(timeMap)) {
      if (!STABLE_SEMVER.test(version) || isInternalDevVersion(version)) continue
      if (typeof publishedAt !== 'string') continue
      const ms = Date.parse(publishedAt)
      if (!Number.isFinite(ms)) continue
      if (compareVersions(version, registryVersion) <= 0) continue
      if (compareVersions(version, latestVersion) > 0) continue
      if (!earliest || ms < earliest.ms) {
        earliest = { version, publishedAt, ms }
      }
    }
  }
  if (earliest) return { version: earliest.version, publishedAt: earliest.publishedAt }
  const fallbackAt =
    timeMap && typeof timeMap[latestVersion] === 'string' ? timeMap[latestVersion] : null
  return { version: latestVersion, publishedAt: fallbackAt }
}

function describeRegistryDistribution(regAgent) {
  const dist = regAgent?.distribution
  if (!dist || typeof dist !== 'object') return 'unknown'
  const parts = []
  if (dist.binary && typeof dist.binary === 'object') {
    parts.push(`binary (${Object.keys(dist.binary).length} targets)`)
  }
  if (typeof dist.npx?.package === 'string') parts.push(`npx:${dist.npx.package}`)
  if (typeof dist.uvx?.package === 'string') parts.push(`uvx:${dist.uvx.package}`)
  return parts.length > 0 ? parts.join(', ') : Object.keys(dist).join(', ') || 'none'
}

function checkFollowedDistributionMismatch(def, registryAgents, registryRelease) {
  if (def.launch.kind === 'package' || def.launch.kind === 'uvx') {
    const rel = registryRelease(registryAgents, def, 'linux', 'x64', { unhashed: true })
    return 'reason' in rel ? rel.reason : null
  }
  if (def.launch.kind === 'binary') {
    let lastReason = null
    for (const [platform, arch] of PLATFORMS_FOR_ARCHIVE_CHECK) {
      const rel = registryRelease(registryAgents, def, platform, arch, { unhashed: true })
      if (!('reason' in rel)) return null
      lastReason = rel.reason
    }
    return lastReason
  }
  return null
}

/**
 * Compares the live ACP Registry and quarantine list against Kettu's catalog and upstream package
 * versions, returning sorted drift findings across all four categories:
 * `new-in-registry`, `distribution-drift`, `quarantined-lag`, and `registry-lag`.
 */
export function evaluateRegistryDrift({
  catalog,
  retiredIds = [],
  registryAgents,
  quarantine = null,
  upstream = new Map(),
  followsRegistry,
  registryRelease,
  compareVersions,
  now = new Date(),
  lagDays = DEFAULT_LAG_DAYS,
  ignoredRegistryIds = DEFAULT_IGNORED_REGISTRY_IDS,
  ignoredDistributionDriftIds = DEFAULT_IGNORED_DISTRIBUTION_DRIFT_IDS,
}) {
  if (!registryAgents) return []
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now))
  const lagThresholdMs = Math.max(0, lagDays) * 24 * 60 * 60_000
  const retiredSet = new Set(retiredIds)
  const ignoredRegSet = new Set(ignoredRegistryIds)
  const ignoredDistSet = new Set(ignoredDistributionDriftIds)
  const { byCatalogId, matchedRegistryIds } = resolveRegistryMatches(catalog, registryAgents)

  const findings = []

  // 1. new-in-registry
  for (const [id, agent] of registryAgents) {
    if (matchedRegistryIds.has(id) || retiredSet.has(id) || ignoredRegSet.has(id)) continue
    const distributions = Object.keys(agent?.distribution ?? {}).sort()
    const version = typeof agent?.version === 'string' ? agent.version : null
    const name = typeof agent?.name === 'string' && agent.name ? agent.name : id
    findings.push({
      kind: 'new-in-registry',
      id,
      name,
      registryId: id,
      registryVersion: version,
      distributions,
      repository: agent?.repository ?? agent?.website ?? null,
      detail: `Listed in the ACP Registry at ${version ?? 'unknown'} (${describeRegistryDistribution(agent)}) and not in Kettu's catalog.`,
    })
  }

  // 2. distribution-drift
  for (const def of catalog) {
    if (ignoredDistSet.has(def.id) || isDirectManagedHarness(def)) continue
    const match = byCatalogId.get(def.id)
    if (!match) continue
    const { agent: regAgent, matchedBy } = match
    const regVersion = typeof regAgent?.version === 'string' ? regAgent.version : null
    const regDist = describeRegistryDistribution(regAgent)

    let kettuSummary = null
    let reason = null
    if (def.launch.kind === 'package' && def.launch.fromVendor) {
      kettuSummary = `fromVendor package ${def.launch.package}`
      reason = `Kettu marks ${def.id} as a vendor npm package (${def.launch.package}), while the ACP Registry lists ${regAgent.id} ${regVersion ?? ''} (${regDist}).`
    } else if (def.launch.kind === 'binary' && def.installs?.archive?.fromVendor) {
      kettuSummary = `fromVendor archive (registryId ${def.registryId})`
      reason =
        matchedBy === 'name'
          ? `Kettu tracks ${def.id} as a vendor archive with registryId "${def.registryId}", while the ACP Registry now lists it as "${regAgent.id}" ${regVersion ?? ''} (${regDist}).`
          : `Kettu marks ${def.id} as a vendor archive, while the ACP Registry lists ${regAgent.id} ${regVersion ?? ''} (${regDist}).`
    } else if (def.launch.kind === 'binary' && !def.installs?.archive) {
      const npmNote = def.installs?.npm ? `, npm ${def.installs.npm}` : ''
      kettuSummary = `binary ${def.launch.command} without archive${npmNote}`
      reason = `Kettu runs ${def.id} as a bare binary (${def.launch.command}${npmNote}) without a Registry archive, while the ACP Registry lists ${regAgent.id} ${regVersion ?? ''} (${regDist}).`
    } else if (followsRegistry(def) && matchedBy === 'registryId' && registryRelease) {
      const mismatch = checkFollowedDistributionMismatch(def, registryAgents, registryRelease)
      if (mismatch) {
        kettuSummary =
          def.launch.kind === 'package'
            ? `package ${def.launch.package}`
            : def.launch.kind === 'uvx'
              ? `uvx ${def.launch.package}`
              : `binary archive ${def.launch.command}`
        reason = `Kettu follows the ACP Registry for ${def.id} (${kettuSummary}), but the Registry entry no longer matches: ${mismatch} (Registry lists ${regDist}).`
      }
    }

    if (reason) {
      findings.push({
        kind: 'distribution-drift',
        id: def.id,
        harness: def.id,
        name: def.name,
        registryId: regAgent.id,
        catalogRegistryId: def.registryId,
        registryVersion: regVersion,
        matchedBy,
        kettuDistribution: kettuSummary,
        registryDistribution: regDist,
        detail: reason,
      })
    }
  }

  // 3 & 4. quarantined-lag and registry-lag (only when quarantine.json loaded cleanly, so a
  // failed quarantine fetch never misclassifies quarantined harnesses as registry-lag).
  if (quarantine !== null) {
    for (const def of catalog) {
      if (!followsRegistry(def)) continue
      const regAgent = registryAgents.get(def.registryId)
      if (!regAgent || typeof regAgent.version !== 'string') continue
      const quarantineReason =
        typeof quarantine[def.registryId] === 'string' ? quarantine[def.registryId] : null
      const up = upstream.get(def.id)
      if (!up || typeof up.latest !== 'string' || isInternalDevVersion(up.latest)) continue
      if (compareVersions(up.latest, regAgent.version) <= 0) continue

      if (quarantineReason !== null) {
        findings.push({
          kind: 'quarantined-lag',
          id: def.id,
          harness: def.id,
          name: def.name,
          registryId: def.registryId,
          registryVersion: regAgent.version,
          upstreamSource: up.source,
          upstreamPackage: up.packageOrRepo,
          upstreamVersion: up.latest,
          publishedAt: up.publishedAt ?? null,
          quarantineReason,
          detail: `Quarantined in the ACP Registry at ${regAgent.version} (${quarantineReason}); upstream ${up.source} (${up.packageOrRepo}) is at ${up.latest}.`,
        })
        continue
      }

      if (up.source !== 'npm') continue
      const lagStart = earliestNewerStablePublish(
        regAgent.version,
        up.latest,
        up.timeMap,
        compareVersions,
      )
      const lagSince = lagStart.publishedAt ?? up.publishedAt ?? null
      if (!lagSince) continue
      const lagSinceMs = Date.parse(lagSince)
      if (!Number.isFinite(lagSinceMs) || nowMs - lagSinceMs < lagThresholdMs) continue
      const ageDays = Math.floor((nowMs - lagSinceMs) / (24 * 60 * 60_000))
      findings.push({
        kind: 'registry-lag',
        id: def.id,
        harness: def.id,
        name: def.name,
        registryId: def.registryId,
        registryVersion: regAgent.version,
        upstreamSource: 'npm',
        upstreamPackage: up.packageOrRepo,
        upstreamVersion: up.latest,
        publishedAt: up.publishedAt ?? null,
        lagSince,
        lagSinceVersion: lagStart.version,
        lagDays: ageDays,
        detail: `ACP Registry stays at ${regAgent.version} while npm ${up.packageOrRepo} reached ${up.latest} (lagging since ${lagStart.version} on ${lagSince}, ${ageDays}d ago).`,
      })
    }
  }

  return findings.sort(
    (a, b) =>
      (DRIFT_KIND_ORDER[a.kind] ?? 99) - (DRIFT_KIND_ORDER[b.kind] ?? 99) ||
      a.id.localeCompare(b.id),
  )
}

/**
 * Merges consecutive failure counts for advisory checks from an earlier drift report, resetting
 * to 0 on pass and incrementing on consecutive failure of the same `(harness, kind)` check.
 */
export function mergeAdvisoryFailures(current, previousAdvisory = []) {
  const priorByKey = new Map(
    (Array.isArray(previousAdvisory) ? previousAdvisory : []).map((entry) => [
      `${entry.harness}:${entry.kind}`,
      entry,
    ]),
  )
  return current.map((entry) => {
    if (entry.status !== 'fail') return { ...entry, failures: 0 }
    const before = priorByKey.get(`${entry.harness}:${entry.kind}`)
    const priorFailures =
      before?.status === 'fail' && Number.isFinite(before.failures) ? before.failures : 0
    return { ...entry, failures: priorFailures + 1 }
  })
}

/**
 * Converts a `harness-drift.json` report into stable issue specifications ready for deduplicated
 * filing. Out-of-range and Registry drift findings file immediately; advisory failures require
 * `minAdvisoryFailures` consecutive failures (default 2) to filter transient network blips.
 */
export function driftIssueSpecs(report, { runUrl = null, minAdvisoryFailures = 2 } = {}) {
  const specs = []
  const runSuffix = runUrl ? ` in ${runUrl}.` : '.'

  for (const entry of report?.outOfRange ?? []) {
    const title = `Harness update out of range: ${entry.name} ${entry.latest}`
    const published = entry.publishedAt ? ` (published ${entry.publishedAt})` : ''
    const lines = [
      `Upstream \`${entry.package}\` published \`${entry.latest}\`${published}, which is outside Kettu's configured update range \`${entry.range}\` for **${entry.name}** (\`${entry.harness}\`).`,
      '',
      'Kettu will not automatically offer or check this version until the catalog update range and protocol mapping are verified and updated.',
      '',
      `Detected at ${report.generatedAt ?? 'unknown'}${runSuffix}`,
    ]
    specs.push({
      category: 'out-of-range',
      title,
      openPrefix: `Harness update out of range: ${entry.name} `,
      type: 'Task',
      body: `${lines.join('\n')}\n`,
    })
  }

  for (const entry of report?.registryDrift ?? []) {
    const title = `Harness registry drift: ${entry.id} (${entry.kind})`
    const lines = [entry.detail, '']
    if (entry.kind === 'new-in-registry') {
      lines.push(`- Registry ID: \`${entry.registryId}\``)
      lines.push(`- Name: ${entry.name}`)
      if (entry.registryVersion) lines.push(`- Registry version: \`${entry.registryVersion}\``)
      if (entry.distributions?.length) {
        lines.push(`- Distributions: ${entry.distributions.map((d) => `\`${d}\``).join(', ')}`)
      }
      if (entry.repository) lines.push(`- Repository: ${entry.repository}`)
    } else if (entry.kind === 'distribution-drift') {
      lines.push(`- Harness: **${entry.name}** (\`${entry.id}\`)`)
      lines.push(`- Kettu config: ${entry.kettuDistribution}`)
      lines.push(
        `- ACP Registry: \`${entry.registryId}\` ${entry.registryVersion ?? ''} (${entry.registryDistribution})`.trim(),
      )
      if (entry.matchedBy === 'name') {
        lines.push(
          `- Note: matched by display name (catalog \`registryId\` is \`${entry.catalogRegistryId}\`).`,
        )
      }
    } else if (entry.kind === 'quarantined-lag') {
      lines.push(`- Harness: **${entry.name}** (\`${entry.id}\`, registry \`${entry.registryId}\`)`)
      lines.push(`- Registry version (quarantined): \`${entry.registryVersion}\``)
      lines.push(
        `- Upstream (${entry.upstreamSource} \`${entry.upstreamPackage}\`): \`${entry.upstreamVersion}\``,
      )
      lines.push(`- Quarantine reason: ${entry.quarantineReason}`)
    } else if (entry.kind === 'registry-lag') {
      lines.push(`- Harness: **${entry.name}** (\`${entry.id}\`, registry \`${entry.registryId}\`)`)
      lines.push(`- Registry version: \`${entry.registryVersion}\``)
      lines.push(`- Upstream npm (\`${entry.upstreamPackage}\`): \`${entry.upstreamVersion}\``)
      lines.push(
        `- Lagging since: \`${entry.lagSinceVersion}\` (${entry.lagSince}, ${entry.lagDays} days)`,
      )
    }
    lines.push('', `Detected at ${report.generatedAt ?? 'unknown'}${runSuffix}`)
    specs.push({
      category: 'registry-drift',
      title,
      openPrefix: null,
      type: 'Task',
      body: `${lines.join('\n')}\n`,
    })
  }

  for (const entry of report?.advisory ?? []) {
    if (entry.status !== 'fail' || (entry.failures ?? 0) < minAdvisoryFailures) continue
    const isVersionCheck = entry.kind === 'version-check'
    const title = isVersionCheck
      ? `Harness check advisory: ${entry.name} version check`
      : entry.version
        ? `Harness check advisory: ${entry.name} ${entry.version}`
        : `Harness check advisory: ${entry.name} ${entry.kind}`
    const openPrefix = isVersionCheck ? null : `Harness check advisory: ${entry.name} `
    const lines = [
      `The advisory check (\`${entry.kind}\`) for **${entry.name}** (\`${entry.harness}\`) failed ${entry.failures} times in a row` +
        (entry.step ? ` at the \`${entry.step}\` step` : '') +
        `.`,
      '',
      `- Detail: ${entry.detail}`,
    ]
    if (entry.version) lines.push(`- Version: \`${entry.version}\``)
    if (entry.url) lines.push(`- Endpoint: ${entry.url}`)
    lines.push(`- Last checked: ${entry.checkedAt ?? report.generatedAt ?? 'unknown'}${runSuffix}`)
    if (entry.log) {
      lines.push(
        '',
        'The end of its log:',
        '',
        '```text',
        entry.log.replaceAll('```', "'''").trimEnd(),
        '```',
      )
    }
    specs.push({
      category: 'advisory',
      title,
      openPrefix,
      type: 'Bug',
      body: `${lines.join('\n')}\n`,
    })
  }

  return specs
}

/**
 * Whether an issue spec is already covered by an existing issue:
 * - any open or closed issue with the exact same title, or
 * - any currently open issue matching `spec.openPrefix` (prevents spamming follow-up releases
 *   while an earlier alert for the same harness is still open).
 */
export function isDuplicateIssue(spec, existingIssues) {
  for (const issue of existingIssues) {
    if (issue?.title === spec.title) return true
    if (
      spec.openPrefix &&
      typeof issue?.title === 'string' &&
      String(issue.state ?? '').toUpperCase() === 'OPEN' &&
      issue.title.startsWith(spec.openPrefix)
    ) {
      return true
    }
  }
  return false
}
