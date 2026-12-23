// @ts-check
// Decides where a release's six protocol bridge files come from, and takes them from the previous
// release when they can be reused. The bridge has a version of its own (native/bridge/version.json),
// so a release that leaves native/bridge alone ships the files its users already have:
//
//   node tools/workflow/protocol-bridge-source.mjs plan [--version <X.Y.Z>]
//     Compares native/bridge at HEAD with the previous release and writes `tag` and `runner` to
//     GITHUB_OUTPUT: a tag to take the files from, or none to build them on the macOS runner. Fails
//     when the bridge changed and its version was not raised, since every app that has that version
//     would keep its old bridge.
//   node tools/workflow/protocol-bridge-source.mjs fetch --tag <vX.Y.Z> --out <folder>
//     Downloads that release's files and writes them only when all six pass its signed manifest.
//     It never falls back to a build: a release whose files fail the check needs a person.
//
// The previous release is the highest version below the one being made (or the highest of all in a
// run without a version) among the published ones. A Beta (a prerelease) counts, since its users
// have its bridge. A draft does not, as nobody has it. Neither does a withdrawn release: one turned
// back into a draft, deleted, titled "Withdrawn", or published with no files left.
//
// Reads GitHub through `gh` (GH_TOKEN, GITHUB_REPOSITORY). No dependencies.

import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  canonicalJson,
  MANIFEST_SIGNING_DOMAIN,
  NATIVE_PLUGINS_MANIFEST_FILE,
  PROTOCOL_BRIDGE_PLUGIN_ID,
  PROTOCOL_BRIDGE_TARGETS,
  protocolBridgeAssetName,
  readProtocolBridgeVersion,
} from './build-native-plugins-manifest.mjs'

/** Any Mac can sign and notarize, and GitHub's Apple silicon runners are often all taken. */
export const BUILD_RUNNER = 'macos-15-intel'
export const REUSE_RUNNER = 'ubuntu-24.04'

const RAISE = 'Raise the version in native/bridge/version.json to build a new bridge.'

/** @typedef {import('./protocol-bridge-source.d.mts').ReleaseInfo} ReleaseInfo */
/** @typedef {import('./protocol-bridge-source.d.mts').BridgeSource} BridgeSource */

/**
 * @param {string} version
 * @returns {number[] | null}
 */
function parts(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  return match && match.slice(1).map(Number)
}

/** @param {string} a @param {string} b */
function compareVersions(a, b) {
  const [left, right] = [parts(a), parts(b)]
  if (!left || !right) throw new Error(`Not an X.Y.Z version: ${left ? b : a}`)
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] - right[i]
  return 0
}

/** @param {ReleaseInfo} release */
function isWithdrawn(release) {
  return release.assetCount === 0 || /\bwithdrawn\b/i.test(release.name ?? '')
}

/**
 * @param {readonly ReleaseInfo[]} releases
 * @param {string} [version] The version being released; none in a run that only checks.
 * @returns {{ previous: ReleaseInfo | null, withdrawn: ReleaseInfo[] }}
 */
export function previousRelease(releases, version) {
  const published = releases.filter(
    ({ tag, draft }) =>
      !draft &&
      tag.startsWith('v') &&
      parts(tag.slice(1)) &&
      (!version || compareVersions(tag.slice(1), version) < 0),
  )
  const [previous = null] = published
    .filter((release) => !isWithdrawn(release))
    .sort((a, b) => compareVersions(b.tag.slice(1), a.tag.slice(1)))
  return { previous, withdrawn: published.filter(isWithdrawn) }
}

/**
 * @param {{
 *   releases: readonly ReleaseInfo[]
 *   version?: string
 *   current: BridgeSource
 *   readSource: (tag: string) => BridgeSource | null
 * }} options
 * @returns {{ tag: string | null, reason: string }} The release to take the files from, or null to
 *   build them.
 */
export function planBridge({ releases, version, current, readSource }) {
  const { previous, withdrawn } = previousRelease(releases, version)
  if (!previous) return { tag: null, reason: 'There is no previous release' }
  const before = readSource(previous.tag)
  if (!before) throw new Error(`Could not read native/bridge of ${previous.tag}`)
  if (before.tree === current.tree) {
    return { tag: previous.tag, reason: `native/bridge is the same as in ${previous.tag}` }
  }
  if (compareVersions(current.version, before.version) <= 0) {
    throw new Error(
      `native/bridge changed since ${previous.tag}, but its version is ${current.version} and was ${before.version} there. ${RAISE}`,
    )
  }
  // Those who installed a withdrawn release may still have its bridge.
  for (const { tag } of withdrawn) {
    const source = readSource(tag)
    if (source?.version === current.version && source.tree !== current.tree) {
      throw new Error(
        `The withdrawn ${tag} already had a bridge ${current.version} with another source. ${RAISE}`,
      )
    }
  }
  return {
    tag: null,
    reason: `The bridge went from ${before.version} in ${previous.tag} to ${current.version}`,
  }
}

/** The release keys the app takes, so a manifest from before a key change still passes. */
function readReleaseKeys() {
  /** @type {{ release: { current: string, next: string } }} */
  const { release } = JSON.parse(
    readFileSync(new URL('../../src/main/update-keys.json', import.meta.url), 'utf8'),
  )
  return [release.current, release.next]
}

/**
 * @param {readonly string[]} keys
 * @param {Buffer} message
 * @param {unknown} signature
 */
function isSigned(keys, message, signature) {
  if (typeof signature !== 'string') return false
  const bytes = Buffer.from(signature, 'base64')
  return keys.some((key) => {
    const x = Buffer.from(key, 'base64').toString('base64url')
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' })
    return verify(null, message, publicKey, bytes)
  })
}

/**
 * Checks a release's bridge files against its signed manifest and returns them, or throws.
 *
 * @param {import('./protocol-bridge-source.d.mts').CheckBridgeOptions} options
 * @returns {import('./protocol-bridge-source.d.mts').BridgeFile[]}
 */
export function checkBridgeFiles(options) {
  const { tag, bridgeVersion, readFile, needsNotarized } = options
  const keys = options.keys ?? readReleaseKeys()
  /** @param {string} problem @returns {never} */
  const refuse = (problem) => {
    throw new Error(`The protocol bridge of ${tag} cannot be reused: ${problem}. ${RAISE}`)
  }
  /** @param {string} name */
  const read = (name) => readFile(name) ?? refuse(`${name} is missing`)

  /** @type {Record<string, unknown> | null} */
  let manifest = null
  try {
    manifest = JSON.parse(read(NATIVE_PLUGINS_MANIFEST_FILE).toString('utf8'))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  if (!manifest || typeof manifest !== 'object') return refuse('its manifest is not a JSON object')
  const { signature, ...unsigned } = manifest
  if (!isSigned(keys, Buffer.from(MANIFEST_SIGNING_DOMAIN + canonicalJson(unsigned)), signature)) {
    refuse('no release key signed its manifest')
  }
  // The signature holds for any release's manifest, so an older one must not pass for this one.
  if (`v${unsigned.kettuVersion}` !== tag) {
    refuse(`its manifest is for Kettu ${unsigned.kettuVersion}`)
  }
  const plugins = /** @type {Record<string, unknown>[]} */ (
    Array.isArray(unsigned.plugins) ? unsigned.plugins : []
  )
  const entries = plugins.filter(({ id }) => id === PROTOCOL_BRIDGE_PLUGIN_ID)
  if (entries.length !== PROTOCOL_BRIDGE_TARGETS.length) {
    refuse(`its manifest lists ${entries.length} builds`)
  }

  return PROTOCOL_BRIDGE_TARGETS.map(([platform, arch]) => {
    const name = protocolBridgeAssetName(bridgeVersion, platform, arch)
    const entry =
      entries.find(
        ({ platforms, arches }) =>
          canonicalJson(platforms) === canonicalJson([platform]) &&
          canonicalJson(arches) === canonicalJson([arch]),
      ) ?? refuse(`its manifest lists no build for ${platform} ${arch}`)
    if (entry.version !== bridgeVersion) refuse(`its manifest lists version ${entry.version}`)
    const bytes = read(name)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (bytes.length !== entry.sizeBytes || sha256 !== entry.sha256) {
      refuse(`${name} is not the file its manifest lists`)
    }
    const program = platform === 'win32' ? 'kettu-protocol-bridge.exe' : 'kettu-protocol-bridge'
    if (!isSigned(keys, Buffer.concat([Buffer.from(`${program}\n`), bytes]), entry.signature)) {
      refuse(`no release key signed ${name}`)
    }
    if (platform !== 'darwin') return { name, bytes, meta: null }
    if (needsNotarized && entry.notarized !== true) refuse(`${name} is not notarized`)
    // What sign-native-plugin-mac.mjs writes beside a build, for the new release's manifest.
    const meta = {
      notarized: entry.notarized === true,
      signingIdentity: String(entry.signingIdentity ?? ''),
    }
    return { name, bytes, meta }
  })
}

/** @param {string[]} args */
function gh(...args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

/** @param {string} repo @returns {ReleaseInfo[]} */
function listReleases(repo) {
  const pages = gh('api', '--paginate', '--slurp', `repos/${repo}/releases?per_page=100`)
  /** @type {{ tag_name: string, name: string | null, draft: boolean, assets: unknown[] }[]} */
  const releases = JSON.parse(pages).flat()
  return releases.map(({ tag_name, name, draft, assets }) => ({
    tag: tag_name,
    name,
    draft,
    assetCount: assets.length,
  }))
}

/**
 * native/bridge at a tag, by the hash git gives the folder; null when the tag has none.
 *
 * @param {string} repo
 * @param {string} tag
 * @returns {BridgeSource | null}
 */
function readTaggedSource(repo, tag) {
  /** @param {string} path */
  const contents = (path) =>
    JSON.parse(gh('api', `repos/${repo}/contents/${path}?ref=refs/tags/${tag}`))
  /** @type {{ name: string, type: string, sha: string }[]} */
  const native = contents('native')
  const folder = native.find(({ name, type }) => name === 'bridge' && type === 'dir')
  if (!folder) return null
  const file = Buffer.from(contents('native/bridge/version.json').content, 'base64')
  return { tree: folder.sha, version: JSON.parse(file.toString('utf8')).version }
}

/** @param {string} repo @param {string} [version] */
function runPlan(repo, version) {
  const cwd = fileURLToPath(new URL('../../', import.meta.url))
  const tree = execFileSync('git', ['rev-parse', 'HEAD:native/bridge'], { cwd, encoding: 'utf8' })
  const { tag, reason } = planBridge({
    releases: listReleases(repo),
    version,
    current: { tree: tree.trim(), version: readProtocolBridgeVersion() },
    readSource: (from) => readTaggedSource(repo, from),
  })
  console.log(`${reason}: ${tag ? `taking the files of ${tag}` : 'building the bridge'}`)
  if (process.env.GITHUB_OUTPUT) {
    const runner = tag ? REUSE_RUNNER : BUILD_RUNNER
    appendFileSync(process.env.GITHUB_OUTPUT, `tag=${tag ?? ''}\nrunner=${runner}\n`)
  }
}

/** @param {string} repo @param {string} tag @param {string} out */
function runFetch(repo, tag, out) {
  const work = mkdtempSync(join(tmpdir(), 'kettu-bridge-'))
  try {
    const patterns = [NATIVE_PLUGINS_MANIFEST_FILE, 'kettu-protocol-bridge-*']
    gh('release', 'download', tag, '-R', repo, '-D', work, ...patterns.flatMap((p) => ['-p', p]))
    const files = checkBridgeFiles({
      tag,
      bridgeVersion: readProtocolBridgeVersion(),
      needsNotarized: process.env.MAC_SIGNED === 'true',
      readFile: (name) =>
        existsSync(join(work, name)) ? readFileSync(join(work, name)) : undefined,
    })
    mkdirSync(out, { recursive: true })
    for (const { name, bytes, meta } of files) {
      writeFileSync(join(out, name), bytes)
      if (meta) writeFileSync(join(out, `${name}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`)
      console.log(`${name}: as in ${tag}`)
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        version: { type: 'string' },
        tag: { type: 'string' },
        out: { type: 'string' },
      },
    })
    const repo = process.env.GITHUB_REPOSITORY || 'KettuAI/Kettu'
    if (positionals[0] === 'plan') runPlan(repo, values.version || undefined)
    else if (positionals[0] === 'fetch' && values.tag && values.out) {
      runFetch(repo, values.tag, resolve(values.out))
    } else {
      throw new Error(
        'Usage: protocol-bridge-source.mjs plan [--version <X.Y.Z>] | fetch --tag <vX.Y.Z> --out <folder>',
      )
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(process.env.GITHUB_ACTIONS ? `::error::${message}` : message)
    process.exitCode = 1
  }
}
