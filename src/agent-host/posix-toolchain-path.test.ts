// Unit tests for POSIX `n` Node version-manager and global npm bin PATH discovery (#6038).

import { describe, expect, it, vi } from 'vitest'
import { findCommand } from './find-command'
import { CLAUDE_CLI, findInstalledCli, packageCli, type CliFiles } from './installed-cli'
import {
  discoverPosixToolchainPaths,
  normalizePosixDir,
  parseNpmrcPrefix,
  withPosixToolchainPaths,
  type PosixToolchainFs,
} from './posix-toolchain-path'

function fakePosixFs(config: {
  dirs?: readonly string[]
  executables?: readonly string[]
  files?: Readonly<Record<string, string>>
  entries?: Readonly<Record<string, readonly string[]>>
}): PosixToolchainFs {
  const dirs = new Set(config.dirs ?? [])
  const executables = new Set(config.executables ?? [])
  const files = config.files ?? {}
  const entries = config.entries ?? {}
  return {
    isDir: async (dir) => dirs.has(dir),
    isExecutable: async (file) => executables.has(file),
    readDir: async (dir) => [...(entries[dir] ?? [])],
    readFile: async (file) => files[file] ?? null,
  }
}

describe('POSIX n Node manager and global npm PATH discovery (#6038)', () => {
  it('discovers $N_PREFIX/bin and detects node, npm, and harness CLIs from a minimal PATH', async () => {
    const fs = fakePosixFs({
      dirs: ['/opt/custom-n/bin'],
      executables: [
        '/opt/custom-n/bin/node',
        '/opt/custom-n/bin/npm',
        '/opt/custom-n/bin/claude',
        '/opt/custom-n/bin/dsh',
      ],
    })

    const augmented = await withPosixToolchainPaths(
      {
        PATH: '/usr/bin:/bin',
        HOME: '/home/dev',
        N_PREFIX: '/opt/custom-n',
      },
      { fs, readNpmGlobalPrefix: null },
    )

    expect(augmented.PATH).toBe('/usr/bin:/bin:/opt/custom-n/bin')

    const lookup = { platform: 'linux' as const, env: augmented, isExecutable: fs.isExecutable }
    expect(await findCommand('node', lookup)).toBe('/opt/custom-n/bin/node')
    expect(await findCommand('npm', lookup)).toBe('/opt/custom-n/bin/npm')

    const cliFiles: CliFiles = {
      isFile: fs.isExecutable,
      realpath: async (file) => file,
      readText: async () => '',
    }
    const claude = await findInstalledCli(CLAUDE_CLI, {
      platform: 'linux',
      env: augmented,
      node: { nodePath: '/opt/custom-n/bin/node' },
      isExecutable: fs.isExecutable,
      isDesktopApp: async () => false,
      files: cliFiles,
      probe: async () => ({ version: '2.1.60' }),
    })
    expect(claude?.installed).toMatchObject({
      path: '/opt/custom-n/bin/claude',
      version: '2.1.60',
      problem: null,
    })

    const dsh = await findInstalledCli(packageCli('dsh'), {
      platform: 'linux',
      env: augmented,
      node: { nodePath: '/opt/custom-n/bin/node' },
      isExecutable: fs.isExecutable,
      isDesktopApp: async () => false,
      files: cliFiles,
      probe: async () => ({ version: '1.2.0' }),
    })
    expect(dsh?.installed).toMatchObject({
      path: '/opt/custom-n/bin/dsh',
      version: '1.2.0',
      problem: null,
    })
  })

  it('discovers standard ~/n/bin, ~/.n/bin, and /usr/local/bin when N_PREFIX is unset', async () => {
    const fs = fakePosixFs({
      dirs: ['/home/dev/n/bin', '/home/dev/.n/bin', '/usr/local/bin'],
      executables: ['/home/dev/n/bin/node', '/home/dev/.n/bin/n', '/usr/local/bin/node'],
    })

    const paths = await discoverPosixToolchainPaths(
      { PATH: '/usr/bin:/bin', HOME: '/home/dev' },
      { fs, readNpmGlobalPrefix: null },
    )

    expect(paths).toEqual(['/home/dev/n/bin', '/home/dev/.n/bin', '/usr/local/bin'])
  })

  it('falls back to the highest semver under <prefix>/n/versions/node/<ver>/bin when active bin lacks node', async () => {
    const fs = fakePosixFs({
      dirs: [
        '/usr/local/bin',
        '/usr/local/n/versions/node',
        '/usr/local/n/versions/node/20.11.1/bin',
        '/usr/local/n/versions/node/22.14.0/bin',
        '/usr/local/n/versions/node/22.9.0/bin',
      ],
      entries: {
        '/usr/local/n/versions/node': ['20.11.1', '22.9.0', '22.14.0', 'not-a-version'],
      },
      executables: [
        '/usr/local/n/versions/node/20.11.1/bin/node',
        '/usr/local/n/versions/node/22.9.0/bin/node',
        '/usr/local/n/versions/node/22.14.0/bin/node',
      ],
    })

    const paths = await discoverPosixToolchainPaths(
      { PATH: '/usr/bin:/bin', HOME: '/home/dev' },
      { fs, readNpmGlobalPrefix: null },
    )

    expect(paths).toEqual(['/usr/local/bin', '/usr/local/n/versions/node/22.14.0/bin'])
  })

  it('resolves global npm bin directories from NPM_CONFIG_PREFIX, ~/.npmrc, and npm prefix -g', async () => {
    const fs = fakePosixFs({
      dirs: [
        '/home/dev/n/bin',
        '/home/dev/.npm-custom/bin',
        '/home/dev/.npm-rc-prefix/bin',
        '/srv/npm-global/bin',
      ],
      executables: ['/home/dev/n/bin/node', '/home/dev/n/bin/npm'],
      files: {
        '/home/dev/.npmrc': [
          '# global npm prefix',
          'registry=https://registry.npmjs.org/',
          'prefix = "${HOME}/.npm-rc-prefix"',
        ].join('\n'),
      },
    })

    const readPrefix = vi.fn(async (npmPath: string, env: Record<string, string | undefined>) => {
      expect(npmPath).toBe('/home/dev/n/bin/npm')
      // Static `n` discovery runs before `npm prefix -g` so `#!/usr/bin/env node` resolves.
      expect(env.PATH).toContain('/home/dev/n/bin')
      return '/srv/npm-global'
    })

    const augmented = await withPosixToolchainPaths(
      {
        PATH: '/usr/bin:/bin',
        HOME: '/home/dev',
        NPM_CONFIG_PREFIX: '~/.npm-custom',
      },
      { fs, readNpmGlobalPrefix: readPrefix },
    )

    expect(readPrefix).toHaveBeenCalledTimes(1)
    expect(augmented.PATH).toBe(
      '/usr/bin:/bin:/home/dev/n/bin:/home/dev/.npm-custom/bin:/home/dev/.npm-rc-prefix/bin:/srv/npm-global/bin',
    )
  })

  it('preserves existing PATH precedence and deduplicates trailing slashes without adding unsafe entries', async () => {
    const fs = fakePosixFs({
      dirs: ['/home/dev/n/bin', '/home/dev/.nvm/versions/node/v22.0.0/bin'],
      executables: ['/home/dev/n/bin/node'],
    })

    const existingEnv = {
      PATH: '/home/dev/.nvm/versions/node/v22.0.0/bin:/home/dev/n/bin/:/usr/bin',
      HOME: '/home/dev',
    }
    const unchanged = await withPosixToolchainPaths(existingEnv, {
      fs,
      readNpmGlobalPrefix: null,
    })
    expect(unchanged).toBe(existingEnv)

    // Path safety checks reject relative paths, PATH separators, control chars, and unresolved vars.
    expect(normalizePosixDir('relative/n', '/home/dev')).toBeNull()
    expect(normalizePosixDir('/tmp/a:/tmp/b', '/home/dev')).toBeNull()
    expect(normalizePosixDir('/tmp/bad\npath', '/home/dev')).toBeNull()
    expect(normalizePosixDir('/tmp/bad\0path', '/home/dev')).toBeNull()
    expect(normalizePosixDir('~/n/', '/home/dev')).toBe('/home/dev/n')
    expect(parseNpmrcPrefix('prefix=${UNKNOWN_VAR}/npm\n', '/home/dev')).toBeNull()
    expect(parseNpmrcPrefix('prefix=~/npm-global\n', '/home/dev')).toBe('/home/dev/npm-global')
  })
})
