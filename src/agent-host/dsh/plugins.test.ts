import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearDshRuntimeWarnings,
  readDshHarnessDiagnostics,
  recordDshRuntimeStderr,
} from './plugins'
import { extractDshPluginWarnings } from './stderr'

describe('dsh plugin diagnostics and stderr parsing', () => {
  const tempDirs: string[] = []

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    for (const dir of tempDirs) clearDshRuntimeWarnings(dir)
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('parses skipped bundles, incompatibility warnings, inactive entries, and redacts secrets and home paths', () => {
    const fakeHome = '/Users/alice/.dsh'
    const stderr = [
      '2026-12-28 04:00:00 [I] app started normally',
      'dsh: skipping profile bundle "dsh-rea": Error: Plugin dsh-rea@0.2.0 is incompatible with dsh 0.4.0-rc.1: requirements {"dsh":"^0.3.0"}.',
      'dsh: skipping profile bundle "@local/missing-bundle": Error: Cannot find module /Users/alice/.dsh/profiles/sdk-preset/node_modules/@local/missing-bundle using token sk-secretvalue1234567890abcdef',
      'dsh: warning: 1 entry did not activate',
      'pure-panel (dsh-pure): init: Failed with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig',
      '    at load (/Users/alice/.dsh/profiles/sdk-preset/node_modules/dsh-pure/index.js:12:4)',
      'dsh: warning: bundle "dsh-extra" bound plugin "helper" to a different copy than earlier bundle',
      '[W] agentPresets agent preset redteam: Unknown plugin @local/broken-tool',
      'dsh: warning: invalid DSH_TELEMETRY_MODE. Feedback uploads and product analytics are disabled.',
    ].join('\n')

    const warnings = extractDshPluginWarnings(stderr, 'runtime', fakeHome)
    expect(warnings).toHaveLength(5)
    expect(warnings[0]).toMatchObject({
      plugin: 'dsh-rea',
      kind: 'incompatible',
      source: 'runtime',
    })
    expect(warnings[1]).toMatchObject({
      plugin: '@local/missing-bundle',
      kind: 'skipped',
    })
    expect(warnings[1]!.message).not.toContain('/Users/alice')
    expect(warnings[1]!.message).not.toContain('sk-secretvalue1234567890abcdef')
    expect(warnings[1]!.message).toContain('~')

    expect(warnings[2]).toMatchObject({
      plugin: 'dsh-pure',
      kind: 'failed',
    })
    expect(warnings[2]!.message).not.toContain('eyJhbGciOiJIUzI1NiJ9')

    expect(warnings[3]).toMatchObject({
      plugin: 'dsh-extra',
      kind: 'warning',
    })
    expect(warnings[4]).toMatchObject({
      plugin: 'preset:redteam',
      kind: 'failed',
    })
  })

  it('scans active profile, sibling profiles read-only without creating files, and merges runtime warnings', async () => {
    const home = await makeTempDir('kettu-dsh-diag-')
    const desktopDir = path.join(home, 'profiles', 'desktop')
    const webDir = path.join(home, 'profiles', 'web')
    await mkdir(path.join(desktopDir, 'node_modules', 'dsh-pure', 'locale'), { recursive: true })
    await mkdir(path.join(desktopDir, 'node_modules', 'dsh-rea'), { recursive: true })
    await mkdir(path.join(webDir, 'node_modules', 'dsh-rea'), { recursive: true })

    await writeFile(
      path.join(desktopDir, 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-desktop',
        dependencies: { 'dsh-pure': '^1.0.0', 'dsh-rea': '^0.5.0' },
        dsh: {
          profile: {
            bundles: [
              '@deepseek-ai/dsh-base',
              '@deepseek-ai/dsh-desktop-host',
              'dsh-pure',
              'dsh-rea',
            ],
          },
        },
      }),
    )
    await writeFile(
      path.join(desktopDir, 'node_modules', 'dsh-pure', 'package.json'),
      JSON.stringify({
        name: 'dsh-pure',
        version: '1.2.0',
        dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: ['web'] } },
      }),
    )
    await writeFile(
      path.join(desktopDir, 'node_modules', 'dsh-pure', 'locale', 'en.json'),
      JSON.stringify({ meta: { title: 'DSH Pure', description: 'Custom modes and panels.' } }),
    )
    await writeFile(
      path.join(desktopDir, 'node_modules', 'dsh-rea', 'package.json'),
      JSON.stringify({
        name: 'dsh-rea',
        version: '0.5.1',
        description: 'MCP tool pack',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
    )
    await writeFile(
      path.join(webDir, 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-web',
        dependencies: { 'dsh-rea': '^0.5.0' },
        dsh: {
          profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-rea'] },
        },
      }),
    )
    await writeFile(
      path.join(webDir, 'node_modules', 'dsh-rea', 'package.json'),
      JSON.stringify({
        name: 'dsh-rea',
        version: '0.5.1',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
    )

    // 1. Before sdk-preset exists, read-only scan must NOT call dumpConfig or create sdk-preset.
    let dumpCalled = 0
    const beforeInit = await readDshHarnessDiagnostics({
      home,
      version: '0.4.0-rc.1',
      dumpConfig: async () => {
        dumpCalled++
        return { dump: null, stderr: '', exitCode: 0, error: null }
      },
    })
    expect(dumpCalled).toBe(0)
    expect(beforeInit.profile).toBe('sdk-preset')
    expect(beforeInit.supportsPresets).toBe(true)
    expect(beforeInit.profileExists).toBe(false)
    expect(beforeInit.activePlugins).toEqual([])
    expect(beforeInit.otherProfiles).toEqual(['desktop', 'web'])
    expect(beforeInit.otherProfilePlugins).toEqual([
      {
        name: 'dsh-pure',
        version: '1.2.0',
        title: 'DSH Pure',
        description: 'Custom modes and panels.',
        profiles: ['desktop'],
        enabledInOther: true,
        hasClientUi: true,
      },
      {
        name: 'dsh-rea',
        version: '0.5.1',
        title: null,
        description: 'MCP tool pack',
        profiles: ['desktop', 'web'],
        enabledInOther: true,
      },
    ])
    await expect(access(path.join(home, 'profiles', 'sdk-preset'))).rejects.toThrow()

    // 2. Once sdk-preset exists with enabled + disabled bundles and warnings, all are reported.
    const activeDir = path.join(home, 'profiles', 'sdk-preset')
    await mkdir(path.join(activeDir, 'node_modules', 'dsh-rea'), { recursive: true })
    await mkdir(path.join(activeDir, 'node_modules', 'dsh-disabled-bundle'), { recursive: true })
    await writeFile(
      path.join(activeDir, 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-sdk-preset',
        dependencies: { 'dsh-rea': '^0.5.0', 'dsh-disabled-bundle': '^1.0.0' },
        dsh: {
          profile: {
            bundles: [
              '@deepseek-ai/dsh-base',
              '@deepseek-ai/dsh-sdk-app',
              '@deepseek-ai/dsh-sdk-preset',
              'dsh-rea',
            ],
          },
        },
      }),
    )
    await writeFile(
      path.join(activeDir, 'node_modules', 'dsh-rea', 'package.json'),
      JSON.stringify({
        name: 'dsh-rea',
        version: '0.5.1',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
    )
    await writeFile(
      path.join(activeDir, 'node_modules', 'dsh-disabled-bundle', 'package.json'),
      JSON.stringify({
        name: 'dsh-disabled-bundle',
        version: '1.0.0',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
    )
    recordDshRuntimeStderr(
      home,
      'dsh: skipping profile bundle "dsh-broken": Error: Plugin dsh-broken@0.1.0 is incompatible with dsh 0.4.0-rc.1: requirements {"dsh":"^0.2.0"}.',
    )

    const afterInit = await readDshHarnessDiagnostics({
      home,
      version: '0.4.0-rc.1',
      dumpConfig: async (profile) => {
        dumpCalled++
        expect(profile).toBe('sdk-preset')
        return {
          dump: {
            registryEnabled: true,
            defaultPreset: 'standard',
            presets: [],
            rows: [{ id: 'rea-mcp', name: 'dsh-rea', disabled: false }],
          },
          stderr: '',
          exitCode: 0,
          error: null,
        }
      },
    })
    expect(dumpCalled).toBe(1)
    expect(afterInit.profileExists).toBe(true)
    expect(afterInit.activePlugins).toEqual([
      {
        name: 'dsh-disabled-bundle',
        version: '1.0.0',
        title: null,
        description: null,
        status: 'disabled',
        source: 'bundle',
      },
      {
        name: 'dsh-rea',
        version: '0.5.1',
        title: null,
        description: null,
        status: 'enabled',
        source: 'bundle',
      },
    ])
    // dsh-rea is now installed in active profile, so only dsh-pure stays in otherProfilePlugins.
    expect(afterInit.otherProfilePlugins.map((p) => p.name)).toEqual(['dsh-pure'])
    expect(afterInit.warnings).toEqual([
      expect.objectContaining({
        plugin: 'dsh-broken',
        kind: 'incompatible',
        source: 'runtime',
      }),
    ])

    // 3. Older DSH versions (< 0.4) report legacy `sdk` profile with `supportsPresets: false`.
    const legacy = await readDshHarnessDiagnostics({ home, version: '0.3.0-rc.4' })
    expect(legacy.profile).toBe('sdk')
    expect(legacy.supportsPresets).toBe(false)
  })
})
