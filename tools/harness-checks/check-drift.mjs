// Standalone harness lag, ACP Registry drift, and direct-CLI advisory checks.
// Writes its own `harness-drift.json` output and never modifies `harness-checks.json` so
// downstream signed-manifest consumers stay 100% isolated from lookahead/advisory signals.
//
//   node tools/harness-checks/check-drift.mjs [--previous <file>] [--out <file>]
//       [--lag-days <days>] [--skip-pi] [--only <section>[,<section>...]]

import { execFileSync } from 'node:child_process'
import { readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { npmView } from './common.mjs'
import {
  DEFAULT_LAG_DAYS,
  evaluateOutOfRange,
  evaluateRegistryDrift,
  mergeAdvisoryFailures,
  normalizeReleaseTag,
  outOfRangeCandidates,
  QUARANTINE_API_URL,
  QUARANTINE_RAW_URL,
  registryGitHubRepoOf,
  registryNpmPackageOf,
  registryUvxPackageOf,
} from './drift-logic.mjs'
import { loadKettu, ROOT } from './kettu.mjs'
import { checkPiRpc } from './pi-rpc.mjs'

const VALID_SECTIONS = new Set(['out-of-range', 'registry', 'version-check', 'pi'])
const FETCH_TIMEOUT_MS = 20_000
const RETRY_DELAY_MS = 2_000
const MAX_VERSION_BYTES = 256 * 1024
const MAX_REGISTRY_BYTES = 4 * 1024 * 1024
const MAX_PACKUMENT_BYTES = 64 * 1024 * 1024
const UPSTREAM_CONCURRENCY = 6

const { values: options } = parseArgs({
  options: {
    previous: { type: 'string' },
    out: { type: 'string', default: 'harness-drift.json' },
    'lag-days': { type: 'string', default: String(DEFAULT_LAG_DAYS) },
    'skip-pi': { type: 'boolean', default: false },
    only: { type: 'string' },
  },
})

const lagDays = Number(options['lag-days'])
if (!Number.isFinite(lagDays) || lagDays < 0) {
  throw new Error(`Invalid --lag-days value: ${options['lag-days']}`)
}

const sections = options.only
  ? new Set(
      options.only
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean),
    )
  : new Set(VALID_SECTIONS)
for (const section of sections) {
  if (!VALID_SECTIONS.has(section)) {
    throw new Error(
      `Unknown section "${section}" in --only (expected ${[...VALID_SECTIONS].join(', ')})`,
    )
  }
}
if (options['skip-pi']) sections.delete('pi')

const now = new Date()
const warnings = []
const warn = (message) => {
  warnings.push(message)
  console.log(`::warning::${message}`)
}

const kettu = await loadKettu()
const catalog = kettu.buildCatalog(null)
const previous = await readPrevious(options.previous)
const npmCache = new Map()

const [outOfRange, registryDrift, versionChecks, piAdvisory] = await Promise.all([
  sections.has('out-of-range') ? runOutOfRange(catalog) : Promise.resolve([]),
  sections.has('registry') ? runRegistryDrift(catalog) : Promise.resolve([]),
  sections.has('version-check') ? runVersionChecks(catalog) : Promise.resolve([]),
  sections.has('pi') ? runPiAdvisory(catalog) : Promise.resolve([]),
])

const rawAdvisory = [...versionChecks, ...piAdvisory].sort(
  (a, b) => a.kind.localeCompare(b.kind) || a.harness.localeCompare(b.harness),
)
const advisory = mergeAdvisoryFailures(rawAdvisory, previous.advisory)

const report = {
  generatedAt: now.toISOString(),
  commit: commitOf(),
  warnings,
  outOfRange,
  registryDrift,
  advisory,
}

const out = path.resolve(options.out)
await writeFile(`${out}.partial`, `${JSON.stringify(report, null, 2)}\n`)
await rename(`${out}.partial`, out)
await summarize(report)

async function runOutOfRange(defs) {
  const candidates = outOfRangeCandidates(defs)
  const items = await mapLimited(candidates, UPSTREAM_CONCURRENCY, async (def) => {
    try {
      const info = await fetchNpmInfo(def.launch.package)
      return evaluateOutOfRange(def, info)
    } catch (error) {
      warn(`out-of-range (${def.id}): could not query ${def.launch.package}: ${error.message}`)
      return null
    }
  })
  return items.filter(Boolean).sort((a, b) => a.harness.localeCompare(b.harness))
}

async function runRegistryDrift(defs) {
  const [registryAgents, quarantine] = await Promise.all([fetchLiveRegistry(), fetchQuarantine()])
  if (!registryAgents) return []

  const upstreamTasks = []
  for (const def of defs) {
    if (!kettu.followsRegistry(def)) continue
    const regAgent = registryAgents.get(def.registryId)
    if (!regAgent) continue
    const isQuarantined = quarantine !== null && typeof quarantine[def.registryId] === 'string'
    if (quarantine === null) continue

    const npmPkg = registryNpmPackageOf(def, regAgent)
    if (npmPkg) {
      upstreamTasks.push({ id: def.id, kind: 'npm', target: npmPkg })
      continue
    }
    if (!isQuarantined) continue
    const uvxPkg = registryUvxPackageOf(def, regAgent)
    if (uvxPkg) {
      upstreamTasks.push({ id: def.id, kind: 'pypi', target: uvxPkg })
      continue
    }
    const repo = registryGitHubRepoOf(def, regAgent)
    if (repo) {
      upstreamTasks.push({ id: def.id, kind: 'github', target: repo })
    }
  }

  const upstream = new Map()
  await mapLimited(upstreamTasks, UPSTREAM_CONCURRENCY, async (task) => {
    try {
      if (task.kind === 'npm') {
        const info = await fetchNpmInfo(task.target)
        if (info?.latest) {
          upstream.set(task.id, {
            source: 'npm',
            packageOrRepo: task.target,
            latest: info.latest,
            publishedAt: info.publishedAt,
            timeMap: info.timeMap,
          })
        }
      } else if (task.kind === 'pypi') {
        const info = await fetchPypiLatest(task.target)
        if (info?.latest) {
          upstream.set(task.id, {
            source: 'pypi',
            packageOrRepo: task.target,
            latest: info.latest,
            publishedAt: info.publishedAt,
          })
        }
      } else if (task.kind === 'github') {
        const info = await fetchGitHubLatestRelease(task.target)
        if (info?.latest) {
          upstream.set(task.id, {
            source: 'github',
            packageOrRepo: task.target.slug,
            latest: info.latest,
            publishedAt: info.publishedAt,
          })
        }
      }
    } catch (error) {
      const label = task.kind === 'github' ? task.target.slug : task.target
      warn(`registry-drift (${task.id}): could not query ${task.kind} ${label}: ${error.message}`)
    }
  })

  return evaluateRegistryDrift({
    catalog: defs,
    retiredIds: kettu.RETIRED_HARNESS_IDS,
    registryAgents,
    quarantine,
    upstream,
    followsRegistry: kettu.followsRegistry,
    registryRelease: kettu.registryRelease,
    compareVersions: kettu.compareVersions,
    now,
    lagDays,
  })
}

async function runVersionChecks(defs) {
  const candidates = defs.filter((def) => def.installs?.versionCheck)
  return mapLimited(candidates, UPSTREAM_CONCURRENCY, async (def) => {
    const check = def.installs.versionCheck
    const rawUrls = check.urls(process.platform, process.arch)
    const urls = (rawUrls.length > 0 ? rawUrls : check.urls('linux', 'x64')).filter((url) =>
      url.startsWith('https://'),
    )
    const errors = []
    for (const url of urls) {
      try {
        const body = await fetchTextWithRetry(url, { maxBytes: MAX_VERSION_BYTES })
        const parsed = kettu.normalizeVersion(check.parse(body))
        if (parsed) {
          return {
            harness: def.id,
            name: def.name,
            kind: 'version-check',
            version: parsed,
            url,
            status: 'pass',
            step: null,
            detail:
              errors.length > 0
                ? `ok via fallback ${url} (${parsed}); earlier failed: ${errors.join('; ')}`
                : `ok (${parsed})`,
            log: null,
            checkedAt: now.toISOString(),
          }
        }
        errors.push(`${url}: response contained no valid semver`)
      } catch (error) {
        errors.push(`${url}: ${error.message}`)
      }
    }
    return {
      harness: def.id,
      name: def.name,
      kind: 'version-check',
      version: null,
      url: urls[0] ?? null,
      status: 'fail',
      step: 'fetch',
      detail: errors.length > 0 ? errors.join('; ') : 'no HTTPS versionCheck URLs configured',
      log: null,
      checkedAt: now.toISOString(),
    }
  })
}

async function runPiAdvisory(defs) {
  const piDef = defs.find((def) => def.id === 'pi')
  if (!piDef) return []
  const result = await checkPiRpc(piDef, kettu, {
    now,
    fetchNpmLatest: async (pkg) => {
      const encoded = encodeURIComponent(pkg).replaceAll('%2F', '%2f')
      try {
        const data = await fetchJsonWithRetry(`https://registry.npmjs.org/${encoded}/latest`, {
          maxBytes: MAX_REGISTRY_BYTES,
        })
        if (typeof data?.version === 'string') return { latest: data.version, publishedAt: null }
      } catch {
        // Fall back to full npm metadata lookup.
      }
      return fetchNpmInfo(pkg)
    },
  })
  return result ? [result] : []
}

async function fetchLiveRegistry() {
  try {
    const data = await fetchJsonWithRetry(kettu.REGISTRY_URL, { maxBytes: MAX_REGISTRY_BYTES })
    const agents = kettu.parseRegistry(data)
    if (!agents) throw new Error('registry payload is missing agents array')
    return agents
  } catch (error) {
    warn(`ACP Registry could not be read (${kettu.REGISTRY_URL}): ${error.message}`)
    return null
  }
}

async function fetchQuarantine() {
  const attempts = [
    { url: QUARANTINE_RAW_URL, headers: {} },
    {
      url: QUARANTINE_API_URL,
      headers: {
        Accept: 'application/vnd.github.raw+json',
        ...(process.env.GH_TOKEN ? { Authorization: `Bearer ${process.env.GH_TOKEN}` } : {}),
      },
    },
  ]
  const errors = []
  for (const attempt of attempts) {
    try {
      const data = await fetchJsonWithRetry(attempt.url, {
        headers: attempt.headers,
        maxBytes: MAX_VERSION_BYTES,
      })
      if (typeof data === 'object' && data !== null && !Array.isArray(data)) return data
      errors.push(`${attempt.url}: expected JSON object`)
    } catch (error) {
      errors.push(`${attempt.url}: ${error.message}`)
    }
  }
  warn(`ACP Registry quarantine.json could not be read: ${errors.join('; ')}`)
  return null
}

/** Reads `dist-tags.latest` and `time` for an npm package, cached per run. */
function fetchNpmInfo(pkg) {
  if (npmCache.has(pkg)) return npmCache.get(pkg)
  const pending = (async () => {
    const encoded = encodeURIComponent(pkg).replaceAll('%2F', '%2f')
    try {
      const data = await fetchJsonWithRetry(`https://registry.npmjs.org/${encoded}`, {
        maxBytes: MAX_PACKUMENT_BYTES,
      })
      const latest =
        typeof data?.['dist-tags']?.latest === 'string' ? data['dist-tags'].latest : null
      const timeMap =
        typeof data?.time === 'object' && data.time !== null && !Array.isArray(data.time)
          ? data.time
          : null
      return { latest, publishedAt: latest ? (timeMap?.[latest] ?? null) : null, timeMap }
    } catch {
      const [tags, times] = await Promise.all([npmView(pkg, ['dist-tags']), npmView(pkg, ['time'])])
      const rawTags = Array.isArray(tags) ? tags.at(-1) : tags
      const rawTimes = Array.isArray(times) ? times.at(-1) : times
      const latest = typeof rawTags?.latest === 'string' ? rawTags.latest : null
      const timeMap =
        typeof rawTimes === 'object' && rawTimes !== null && !Array.isArray(rawTimes)
          ? rawTimes
          : null
      return { latest, publishedAt: latest ? (timeMap?.[latest] ?? null) : null, timeMap }
    }
  })()
  npmCache.set(pkg, pending)
  return pending
}

async function fetchPypiLatest(pkg) {
  const data = await fetchJsonWithRetry(`https://pypi.org/pypi/${encodeURIComponent(pkg)}/json`, {
    maxBytes: MAX_REGISTRY_BYTES,
  })
  const latest = kettu.normalizeVersion(data?.info?.version)
  const files = latest && Array.isArray(data?.releases?.[latest]) ? data.releases[latest] : []
  const publishedAt =
    typeof files[0]?.upload_time_iso_8601 === 'string' ? files[0].upload_time_iso_8601 : null
  return { latest, publishedAt }
}

async function fetchGitHubLatestRelease({ owner, repo }) {
  if (process.env.GH_TOKEN) {
    try {
      const data = await fetchJsonWithRetry(
        `https://api.github.com/repos/${owner}/${repo}/releases/latest`,
        {
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${process.env.GH_TOKEN}`,
          },
          maxBytes: MAX_VERSION_BYTES,
        },
      )
      const latest = normalizeReleaseTag(data?.tag_name)
      if (latest) {
        return {
          latest,
          publishedAt: typeof data?.published_at === 'string' ? data.published_at : null,
        }
      }
    } catch {
      // Fall back to the unauthenticated releases/latest redirect.
    }
  }
  const response = await fetch(`https://github.com/${owner}/${repo}/releases/latest`, {
    redirect: 'manual',
    headers: { 'User-Agent': 'kettu-harness-checks' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  const location = response.headers.get('location')
  void response.body?.cancel()
  const match = typeof location === 'string' ? /\/releases\/tag\/([^/?#]+)/.exec(location) : null
  if (!match) throw new Error(`releases/latest gave HTTP ${response.status} without tag redirect`)
  const tag = decodeURIComponent(match[1])
  const latest = normalizeReleaseTag(tag)
  if (!latest) throw new Error(`releases/latest tag "${tag}" is not a valid version`)
  return { latest, publishedAt: null }
}

async function fetchTextWithRetry(url, { headers = {}, maxBytes = MAX_REGISTRY_BYTES } = {}) {
  let lastError = null
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
    try {
      const response = await fetch(url, {
        redirect: 'follow',
        headers: { 'User-Agent': 'kettu-harness-checks', ...headers },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!response.ok) {
        void response.body?.cancel()
        const error = new Error(`HTTP ${response.status}`)
        if (response.status >= 500 || response.status === 429) {
          lastError = error
          continue
        }
        throw error
      }
      return await readLimitedText(response, maxBytes)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? new Error('request failed')
}

async function fetchJsonWithRetry(url, options = {}) {
  let lastError = null
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
    try {
      const text = await fetchTextWithRetry(url, options)
      return JSON.parse(text)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? new Error('JSON fetch failed')
}

async function readLimitedText(response, maxBytes) {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new Error(`response exceeded ${maxBytes} bytes`)
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

async function mapLimited(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

async function readPrevious(file) {
  const none = { advisory: [] }
  if (!file) return none
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return none
    throw error
  }
  const data = JSON.parse(text)
  return { advisory: Array.isArray(data?.advisory) ? data.advisory : [] }
}

function commitOf() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
}

function summarize(data) {
  const lines = ['## Harness drift and advisory checks', '']

  if (data.warnings.length > 0) {
    lines.push('### Warnings', '')
    for (const warning of data.warnings) lines.push(`- ${warning}`)
    lines.push('')
  }

  lines.push('### Out-of-range updates', '')
  if (data.outOfRange.length === 0) {
    lines.push('None.', '')
  } else {
    lines.push(
      '| Harness | Package | Range | Latest | Published |',
      '| --- | --- | --- | --- | --- |',
    )
    for (const item of data.outOfRange) {
      lines.push(
        `| ${item.harness} | \`${item.package}\` | \`${item.range}\` | \`${item.latest}\` | ${item.publishedAt ?? 'unknown'} |`,
      )
    }
    lines.push('')
  }

  lines.push('### ACP Registry drift', '')
  if (data.registryDrift.length === 0) {
    lines.push('None.', '')
  } else {
    lines.push('| Kind | ID | Detail |', '| --- | --- | --- |')
    for (const item of data.registryDrift) {
      lines.push(`| \`${item.kind}\` | \`${item.id}\` | ${item.detail.replaceAll('|', '\\|')} |`)
    }
    lines.push('')
  }

  lines.push('### Advisory checks', '')
  if (data.advisory.length === 0) {
    lines.push('None.', '')
  } else {
    lines.push('| Harness | Kind | Version | Result | Detail |', '| --- | --- | --- | --- | --- |')
    for (const item of data.advisory) {
      const status = item.status === 'pass' ? 'pass' : `fail (${item.failures} in a row)`
      lines.push(
        `| ${item.harness} | \`${item.kind}\` | ${item.version ?? '-'} | ${status} | ${String(item.detail ?? '').replaceAll('|', '\\|')} |`,
      )
    }
    lines.push('')
  }

  const text = `${lines.join('\n')}\n`
  console.log(text)
  if (process.env.GITHUB_STEP_SUMMARY) {
    return writeFile(process.env.GITHUB_STEP_SUMMARY, text, { flag: 'a' })
  }
  return undefined
}
