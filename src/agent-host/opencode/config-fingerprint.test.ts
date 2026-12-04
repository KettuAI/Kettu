import { mkdir, rename, rm, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { tempFolder } from '../testing/temp'
import {
  fingerprintOpenCodeProjectConfig,
  fingerprintOpenCodeUserConfig,
  openCodeProjectConfigFiles,
  openCodeUserConfigFiles,
  openCodeUserWatchTargets,
} from './config-fingerprint'

const PLATFORM = process.platform as Platform

function envLookup(env: Record<string, string | undefined>): (name: string) => string | undefined {
  return (name) => env[name]
}

describe('openCodeUserConfigFiles and watch targets', () => {
  it('resolves default XDG config, auth.json, and custom OPENCODE_CONFIG / OPENCODE_CONFIG_DIR', () => {
    const defaults = openCodeUserConfigFiles(envLookup({}), '/home/alice', 'linux')
    expect(defaults).toEqual([
      '/home/alice/.config/opencode/opencode.json',
      '/home/alice/.config/opencode/opencode.jsonc',
      '/home/alice/.config/opencode/config.json',
      '/home/alice/.local/share/opencode/auth.json',
    ])

    const custom = openCodeUserConfigFiles(
      envLookup({
        XDG_CONFIG_HOME: '/etc/xdg-alice',
        XDG_DATA_HOME: 'data-home',
        OPENCODE_CONFIG_DIR: 'alt-opencode',
        OPENCODE_CONFIG: '/opt/opencode/override.jsonc',
      }),
      '/home/alice',
      'linux',
    )
    expect(custom).toEqual([
      '/etc/xdg-alice/opencode/opencode.json',
      '/etc/xdg-alice/opencode/opencode.jsonc',
      '/etc/xdg-alice/opencode/config.json',
      '/home/alice/alt-opencode/opencode.json',
      '/home/alice/alt-opencode/opencode.jsonc',
      '/home/alice/alt-opencode/config.json',
      '/opt/opencode/override.jsonc',
      '/home/alice/data-home/opencode/auth.json',
    ])

    const targets = openCodeUserWatchTargets(
      envLookup({
        OPENCODE_CONFIG_DIR: '/custom/dir',
        OPENCODE_CONFIG: '/custom/dir/override.json',
      }),
      '/home/alice',
      'linux',
    )
    expect(targets).toEqual([
      {
        dir: '/home/alice/.config/opencode',
        names: ['opencode.json', 'opencode.jsonc', 'config.json'],
      },
      {
        dir: '/custom/dir',
        names: ['opencode.json', 'opencode.jsonc', 'config.json', 'override.json'],
      },
      {
        dir: '/home/alice/.local/share/opencode',
        names: ['auth.json'],
      },
    ])
  })

  it('resolves Windows paths and deduplicates overlapping OPENCODE_CONFIG', () => {
    const files = openCodeUserConfigFiles(
      envLookup({
        OPENCODE_CONFIG: 'C:\\Users\\alice\\.config\\opencode\\OPENCODE.JSON',
      }),
      'C:\\Users\\alice',
      'win32',
    )
    expect(files).toEqual([
      'C:\\Users\\alice\\.config\\opencode\\opencode.json',
      'C:\\Users\\alice\\.config\\opencode\\opencode.jsonc',
      'C:\\Users\\alice\\.config\\opencode\\config.json',
      'C:\\Users\\alice\\.local\\share\\opencode\\auth.json',
    ])
  })

  it('lists project root and .opencode config candidates', () => {
    expect(openCodeProjectConfigFiles('/work/app', 'linux')).toEqual([
      '/work/app/opencode.json',
      '/work/app/opencode.jsonc',
      '/work/app/.opencode/opencode.json',
      '/work/app/.opencode/opencode.jsonc',
    ])
  })
})

describe('OpenCode config fingerprinting', () => {
  it('changes when opencode.json, opencode.jsonc, auth.json, or OPENCODE_CONFIG_CONTENT changes', async () => {
    const home = await tempFolder('kettu-opencode-fp-')
    const configDir = path.join(home, '.config', 'opencode')
    const dataDir = path.join(home, '.local', 'share', 'opencode')
    await mkdir(configDir, { recursive: true })
    await mkdir(dataDir, { recursive: true })

    const empty = await fingerprintOpenCodeUserConfig({
      getEnv: envLookup({}),
      home,
      platform: PLATFORM,
    })
    expect(empty.exists).toBe(false)
    expect(empty.latestMtimeMs).toBe(0)

    const jsonPath = path.join(configDir, 'opencode.json')
    await writeFile(jsonPath, '{"provider":{}}', 'utf8')
    const afterCreate = await fingerprintOpenCodeUserConfig({
      getEnv: envLookup({}),
      home,
      platform: PLATFORM,
    })
    expect(afterCreate.exists).toBe(true)
    expect(afterCreate.latestMtimeMs).toBeGreaterThan(0)
    expect(afterCreate.fingerprint).not.toBe(empty.fingerprint)

    // Atomic replacement (write temp + rename) changes inode and updates fingerprint.
    const tmp = `${jsonPath}.tmp`
    await writeFile(tmp, '{"provider":{"custom":{"models":{"m1":{}}}}}', 'utf8')
    await rename(tmp, jsonPath)
    const afterReplace = await fingerprintOpenCodeUserConfig({
      getEnv: envLookup({}),
      home,
      platform: PLATFORM,
    })
    expect(afterReplace.fingerprint).not.toBe(afterCreate.fingerprint)

    // Adding opencode.jsonc or auth.json also changes the fingerprint.
    await writeFile(path.join(configDir, 'opencode.jsonc'), '// comment\n{}', 'utf8')
    const afterJsonc = await fingerprintOpenCodeUserConfig({
      getEnv: envLookup({}),
      home,
      platform: PLATFORM,
    })
    expect(afterJsonc.fingerprint).not.toBe(afterReplace.fingerprint)

    await writeFile(path.join(dataDir, 'auth.json'), '{"custom":{"type":"api"}}', 'utf8')
    const afterAuth = await fingerprintOpenCodeUserConfig({
      getEnv: envLookup({}),
      home,
      platform: PLATFORM,
    })
    expect(afterAuth.fingerprint).not.toBe(afterJsonc.fingerprint)

    // Inline OPENCODE_CONFIG_CONTENT changes the fingerprint without disk I/O.
    const withInline = await fingerprintOpenCodeUserConfig({
      getEnv: envLookup({ OPENCODE_CONFIG_CONTENT: '{"provider":{"inline":{}}}' }),
      home,
      platform: PLATFORM,
    })
    expect(withInline.fingerprint).not.toBe(afterAuth.fingerprint)

    // Removing files changes the fingerprint again.
    await rm(jsonPath)
    const afterDelete = await fingerprintOpenCodeUserConfig({
      getEnv: envLookup({}),
      home,
      platform: PLATFORM,
    })
    expect(afterDelete.fingerprint).not.toBe(afterAuth.fingerprint)
  })

  it('tracks project opencode.json(c) changes and reports latestMtimeMs accurately', async () => {
    const repo = await tempFolder('kettu-opencode-proj-fp-')
    const initial = await fingerprintOpenCodeProjectConfig(repo, PLATFORM)
    expect(initial.exists).toBe(false)

    const projFile = path.join(repo, 'opencode.jsonc')
    await writeFile(projFile, '{}', 'utf8')
    const created = await fingerprintOpenCodeProjectConfig(repo, PLATFORM)
    expect(created.exists).toBe(true)
    expect(created.fingerprint).not.toBe(initial.fingerprint)

    const futureSec = Math.floor(Date.now() / 1000) + 60
    await utimes(projFile, futureSec, futureSec)
    const touched = await fingerprintOpenCodeProjectConfig(repo, PLATFORM)
    expect(touched.fingerprint).not.toBe(created.fingerprint)
    expect(touched.latestMtimeMs).toBeGreaterThanOrEqual(futureSec * 1000)
  })
})
