// What a package may do beyond being read: its MCP servers and native code, by the digest of each,
// and what a newer version asks for that the installed one does not.

import { createHash } from 'node:crypto'
import type { PluginAllowance } from '@shared/plugin-allowances'
import type { PluginContents, PluginHeldServer } from '@shared/plugins'
import { addedAllowances } from './allowances'
import { packagePath } from './manifest'
import type { PortableServer } from './mcp'
import type { PluginPackage } from './package'
import type { PluginAccessDigests } from './store'

/** The file extensions of native binaries, whose arrival holds an update for the user. */
const NATIVE_BINARY_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.wasm',
  '.node',
])

/** Whether a path inside the package names a native binary. */
export function isNativeBinaryPackagePath(relPath: string): boolean {
  const lower = relPath.toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot >= 0 && NATIVE_BINARY_EXTENSIONS.has(lower.slice(dot))
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`
}

/** Package-relative paths referenced by a stdio server's arguments (`./...` or `${PLUGIN_ROOT}/...`). */
function serverReferencedPaths(server: Extract<PortableServer, { type: 'stdio' }>): string[] {
  const paths = new Set<string>()
  const add = (candidate: string): void => {
    const resolved = packagePath(candidate)
    if (resolved !== null) paths.add(resolved)
  }
  for (const arg of server.args) {
    if (arg.startsWith('./')) {
      add(arg)
    } else if (arg.startsWith('${PLUGIN_ROOT}/')) {
      add(`./${arg.slice('${PLUGIN_ROOT}/'.length)}`)
    }
  }
  return [...paths].sort()
}

/**
 * Computes canonical SHA-256 digests of every MCP server definition (including `env`, `headers`,
 * `command`, `args`, `cwd`, `url`, and bundled executable/script file contents) and any Tier 3
 * `native` declaration or native binary files in the package.
 */
export function computePackageAccessDigests(pkg: PluginPackage): PluginAccessDigests {
  const fileHashes = new Map<string, string>()
  const hashFile = (relPath: string): string | null => {
    const cached = fileHashes.get(relPath)
    if (cached !== undefined) return cached
    const file = pkg.files.find((entry) => entry.path === relPath)
    if (!file) return null
    const digest = sha256Hex(file.data)
    fileHashes.set(relPath, digest)
    return digest
  }

  const servers: Record<string, string> = {}
  for (const srv of pkg.servers) {
    const payload =
      srv.type === 'stdio'
        ? {
            type: srv.type,
            command: srv.command,
            bundled: srv.bundled,
            bundledHash: srv.bundled ? hashFile(srv.command) : null,
            args: srv.args,
            argFiles: serverReferencedPaths(srv)
              .map((relPath) => [relPath, hashFile(relPath)] as const)
              .filter(([, digest]) => digest !== null),
            env: [...srv.env].sort(([a], [b]) => a.localeCompare(b)),
            cwd: srv.cwd,
          }
        : {
            type: srv.type,
            url: srv.url,
            headers: [...srv.headers].sort(([a], [b]) =>
              a.toLowerCase().localeCompare(b.toLowerCase()),
            ),
          }
    servers[srv.name] = sha256Hex(stableJson(payload))
  }

  const nativeJsonFiles = ['native.json', 'sh.kettu/native.json']
    .map((relPath) => [relPath, hashFile(relPath)] as const)
    .filter(([, digest]) => digest !== null)
  const nativeBinaries = pkg.files
    .filter((entry) => isNativeBinaryPackagePath(entry.path))
    .map((entry) => [entry.path, hashFile(entry.path)] as const)
    .sort(([a], [b]) => a.localeCompare(b))
  const manifestNative = pkg.manifest.kettu?.native ?? null
  const hasNative = pkg.contents.native === true || nativeBinaries.length > 0
  const native = hasNative
    ? sha256Hex(
        stableJson({
          manifestNative,
          nativeJsonFiles,
          nativeBinaries,
        }),
      )
    : null

  return { servers, native }
}

export interface AddedAccess {
  script: boolean
  permissions: string[]
  servers: PluginHeldServer[]
  native: boolean
  nativeDigest?: string
  /** What an agent may newly do without asking; absent without any. */
  allows?: PluginAllowance[]
}

/** What a newer version asks for or changes in privileged capabilities compared to the installed one. */
export function addedAccess(
  before: Pick<PluginContents, 'script' | 'permissions'> &
    Partial<Pick<PluginContents, 'servers' | 'native' | 'allows'>>,
  after: Pick<PluginContents, 'script' | 'permissions'> &
    Partial<Pick<PluginContents, 'servers' | 'native' | 'allows'>>,
  digests?: {
    before?: PluginAccessDigests | null
    after?: PluginAccessDigests | null
  },
): AddedAccess {
  const beforeServers = new Map((before.servers ?? []).map((srv) => [srv.name, srv]))
  const beforeServerDigests = digests?.before?.servers
  const afterServerDigests = digests?.after?.servers
  const servers: PluginHeldServer[] = []
  for (const srv of after.servers ?? []) {
    const prev = beforeServers.get(srv.name)
    const afterDigest = afterServerDigests?.[srv.name]
    const beforeDigest = beforeServerDigests?.[srv.name]
    if (!prev) {
      servers.push({
        name: srv.name,
        type: srv.type,
        runs: srv.runs,
        change: 'added',
        ...(afterDigest ? { digest: afterDigest } : {}),
      })
      continue
    }
    const changed =
      prev.type !== srv.type ||
      prev.runs !== srv.runs ||
      (afterDigest !== undefined && beforeDigest !== afterDigest)
    if (changed) {
      servers.push({
        name: srv.name,
        type: srv.type,
        runs: srv.runs,
        change: 'changed',
        ...(afterDigest ? { digest: afterDigest } : {}),
      })
    }
  }

  const allows = addedAllowances(before.allows ?? [], after.allows ?? [])
  const afterNativeDigest = digests?.after?.native ?? undefined
  const beforeNativeDigest = digests?.before?.native ?? undefined
  const beforeHasNative = before.native === true || beforeNativeDigest !== undefined
  const afterHasNative = after.native === true || afterNativeDigest !== undefined
  const native =
    afterHasNative &&
    (!beforeHasNative ||
      (afterNativeDigest !== undefined && beforeNativeDigest !== afterNativeDigest))

  return {
    script: before.script === null && after.script !== null,
    permissions: after.permissions.filter((item) => !before.permissions.includes(item)),
    servers,
    native,
    ...(native && afterNativeDigest ? { nativeDigest: afterNativeDigest } : {}),
    ...(allows.length > 0 ? { allows } : {}),
  }
}
