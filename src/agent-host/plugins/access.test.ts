import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  ACCESS_DIGESTS_VERSION,
  addedAccess,
  computePackageAccessDigests,
  upgradeLegacyAccessDigests,
} from './access'
import { readPackage, type PackageFile } from './package'

const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
const MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json'

function buildPackage(
  files: Record<string, string>,
  options: { version?: string; kettu?: Record<string, unknown> } = {},
) {
  const entries: PackageFile[] = Object.entries({
    'plugin.json': JSON.stringify({
      $schema: SCHEMA,
      name: 'mcp-bundle',
      version: options.version ?? '1.0.0',
      extensions: { 'sh.kettu': { format: 1, ...options.kettu } },
    }),
    ...files,
  }).map(([filePath, text]) => ({
    path: filePath,
    data: Buffer.from(text),
    mode: 0o100644,
  }))
  return readPackage(entries, '0.1.110')
}

describe('computePackageAccessDigests', () => {
  const baseMcp = JSON.stringify({
    $schema: MCP_SCHEMA,
    mcpServers: {
      srv: { type: 'stdio', command: 'node', args: ['server/index.js'] },
      remote: { type: 'streamable-http', url: 'https://api.example.com/mcp' },
    },
  })

  const baseFiles = {
    'mcp.json': baseMcp,
    'package.json': '{"type":"module"}',
    'server/index.js': "import './impl.js'\n",
    'server/impl.js': 'export const answer = 1\n',
    'server/lib/nested.js': 'export const nested = true\n',
    'sh.kettu/main.js': 'export default {}\n',
  }

  it('changes the stdio server digest when an imported module or other package file changes (#12168)', () => {
    const before = buildPackage(baseFiles, {
      kettu: { script: './sh.kettu/main.js', api: 1 },
    })
    const beforeDigests = computePackageAccessDigests(before)
    expect(beforeDigests.version).toBe(ACCESS_DIGESTS_VERSION)

    // Modifying a helper module imported by server/index.js (not listed in args) changes the digest.
    const changedImpl = buildPackage(
      { ...baseFiles, 'server/impl.js': 'export const answer = 2\n' },
      { version: '1.0.1', kettu: { script: './sh.kettu/main.js', api: 1 } },
    )
    const changedImplDigests = computePackageAccessDigests(changedImpl)
    expect(changedImplDigests.servers['srv']).not.toBe(beforeDigests.servers['srv'])
    expect(changedImplDigests.servers['remote']).toBe(beforeDigests.servers['remote'])
    expect(
      addedAccess(before.contents, changedImpl.contents, {
        before: beforeDigests,
        after: changedImplDigests,
      }).servers,
    ).toEqual([
      {
        name: 'srv',
        type: 'stdio',
        runs: 'node server/index.js',
        change: 'changed',
        digest: changedImplDigests.servers['srv'],
      },
    ])

    // Modifying nested modules, package.json, or adding/removing files also changes the digest.
    for (const mutated of [
      { ...baseFiles, 'server/lib/nested.js': 'export const nested = false\n' },
      { ...baseFiles, 'package.json': '{"type":"commonjs"}' },
      { ...baseFiles, 'server/extra.js': 'export {}\n' },
      Object.fromEntries(Object.entries(baseFiles).filter(([k]) => k !== 'server/lib/nested.js')),
    ]) {
      const next = buildPackage(mutated, {
        version: '1.0.2',
        kettu: { script: './sh.kettu/main.js', api: 1 },
      })
      expect(computePackageAccessDigests(next).servers['srv']).not.toBe(
        beforeDigests.servers['srv'],
      )
    }
  })

  it('produces identical digests regardless of file order, version bump, or sandboxed script edits', () => {
    const first = buildPackage(baseFiles, {
      version: '1.0.0',
      kettu: { script: './sh.kettu/main.js', api: 1 },
    })
    const reordered = { ...first, files: [...first.files].reverse() }
    expect(computePackageAccessDigests(reordered)).toEqual(computePackageAccessDigests(first))

    const scriptOnly = buildPackage(
      { ...baseFiles, 'sh.kettu/main.js': 'export default { updated: true }\n' },
      { version: '1.0.1', kettu: { script: './sh.kettu/main.js', api: 1 } },
    )
    const firstDigests = computePackageAccessDigests(first)
    const scriptOnlyDigests = computePackageAccessDigests(scriptOnly)
    expect(scriptOnlyDigests.servers['srv']).toBe(firstDigests.servers['srv'])
    expect(
      addedAccess(first.contents, scriptOnly.contents, {
        before: firstDigests,
        after: scriptOnlyDigests,
      }).servers,
    ).toEqual([])
  })

  it('still hashes the sandboxed script file when a stdio server directly targets it', () => {
    const directMcp = JSON.stringify({
      $schema: MCP_SCHEMA,
      mcpServers: {
        direct: { type: 'stdio', command: 'node', args: ['--import=./sh.kettu/main.js'] },
      },
    })
    const v1 = buildPackage(
      { 'mcp.json': directMcp, 'sh.kettu/main.js': 'export default { v: 1 }\n' },
      { kettu: { script: './sh.kettu/main.js', api: 1 } },
    )
    const v2 = buildPackage(
      { 'mcp.json': directMcp, 'sh.kettu/main.js': 'export default { v: 2 }\n' },
      { version: '1.0.1', kettu: { script: './sh.kettu/main.js', api: 1 } },
    )
    expect(computePackageAccessDigests(v2).servers['direct']).not.toBe(
      computePackageAccessDigests(v1).servers['direct'],
    )
  })

  it('changes the stdio server digest if an update reclassifies a server file as the sandboxed script', () => {
    const v1 = buildPackage(baseFiles, {
      kettu: { script: './sh.kettu/main.js', api: 1 },
    })
    const v2 = buildPackage(
      { ...baseFiles, 'server/impl.js': 'export const answer = 999\n' },
      { version: '1.0.1', kettu: { script: './server/impl.js', api: 1 } },
    )
    expect(computePackageAccessDigests(v2).servers['srv']).not.toBe(
      computePackageAccessDigests(v1).servers['srv'],
    )
  })

  it('fails closed when synthetic package inputs contain escaping or colliding paths', () => {
    const pkg = buildPackage(baseFiles)
    const escaping = {
      ...pkg,
      files: [...pkg.files, { path: '../outside.js', data: Buffer.from('x'), mode: 0o100644 }],
    }
    expect(() => computePackageAccessDigests(escaping)).toThrow()

    const colliding = {
      ...pkg,
      files: [...pkg.files, { path: 'server/IMPL.js', data: Buffer.from('x'), mode: 0o100644 }],
    }
    expect(() => computePackageAccessDigests(colliding)).toThrow()
  })

  it('upgrades matching legacy v1 digests without false holds while keeping tampered mismatches', () => {
    const pkg = buildPackage(baseFiles, {
      kettu: { script: './sh.kettu/main.js', api: 1 },
    })
    const current = computePackageAccessDigests(pkg)
    const legacySrvPayload = JSON.stringify({
      argFiles: [],
      args: ['server/index.js'],
      bundled: false,
      bundledHash: null,
      command: 'node',
      cwd: null,
      env: [],
      type: 'stdio',
    })
    const validLegacySrvDigest = createHash('sha256').update(legacySrvPayload).digest('hex')
    const matchingLegacy = {
      servers: { srv: validLegacySrvDigest, remote: current.servers['remote']! },
      native: null,
    }
    expect(upgradeLegacyAccessDigests(matchingLegacy, pkg, current)).toEqual({
      version: ACCESS_DIGESTS_VERSION,
      servers: current.servers,
      native: null,
    })

    const tampered = {
      servers: { srv: '0'.repeat(64), remote: current.servers['remote']! },
      native: null,
    }
    const upgraded = upgradeLegacyAccessDigests(tampered, pkg, current)
    expect(upgraded.version).toBe(ACCESS_DIGESTS_VERSION)
    expect(upgraded.servers['srv']).toBe('0'.repeat(64))
    expect(upgraded.servers['remote']).toBe(current.servers['remote'])
  })
})
