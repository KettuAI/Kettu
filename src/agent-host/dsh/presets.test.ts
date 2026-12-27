import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseDocument } from 'yaml'
import { presetPatch } from './patch'
import {
  DSH_SDK_PRESET_PROFILE,
  DSH_SDK_PROFILE,
  dshProfileForVersion,
  parseDshConfigDump,
  presetsStamp,
  supportsDshPresets,
} from './presets'

describe('dsh agent presets', () => {
  const tempDirs: string[] = []

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('routes >= 0.4.0-rc.1 to sdk-preset and keeps older or unknown versions on sdk', () => {
    expect(supportsDshPresets(null)).toBe(false)
    expect(supportsDshPresets(undefined)).toBe(false)
    expect(supportsDshPresets('')).toBe(false)
    expect(supportsDshPresets('0.2.2-rc.5')).toBe(false)
    expect(supportsDshPresets('0.3.0-rc.4')).toBe(false)
    expect(supportsDshPresets('0.4.0-alpha.3')).toBe(false)
    expect(dshProfileForVersion('0.3.0-rc.4')).toBe(DSH_SDK_PROFILE)

    expect(supportsDshPresets('0.4.0-rc.1')).toBe(true)
    expect(supportsDshPresets('v0.4.0-rc.2')).toBe(true)
    expect(supportsDshPresets('0.4.0')).toBe(true)
    expect(supportsDshPresets('0.5.0')).toBe(true)
    expect(dshProfileForVersion('0.4.0-rc.1')).toBe(DSH_SDK_PRESET_PROFILE)
  })

  it('parses --dump-config YAML with !!js tags safely and distinguishes built-in vs custom presets', () => {
    const dump = `
# == @deepseek-ai/dsh-base, patched by @deepseek-ai/dsh-sdk-preset
- id: agent-preset-registry
  name: '@deepseek-ai/dsh-agent-preset-registry'
  disabled: false
  config:
    default: ptc
- id: hmr
  name: '@deepseek-ai/dsh-hmr'
  disabled: !!js "!ctx.get('profileContext')"
- id: preset-standard
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: standard
    order: 1
    plugins:
      - id: tool-bash
        name: '@deepseek-ai/dsh-tool-bash'
        disabled: !!js process.platform === 'win32'
- id: preset-ptc
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: ptc
    order: 3
    plugins: []
- id: preset-chat
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: chat
    order: 2
    plugins: []
- id: preset-redteam
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: redteam
    name: Red Team
    description: Security auditing toolset.
    order: 10
    plugins: []
- id: preset-disabled
  name: '@deepseek-ai/dsh-agent-preset'
  disabled: true
  config:
    id: ignored
    name: Disabled Preset
    plugins: []
`
    const parsed = parseDshConfigDump(dump)
    expect(parsed.registryEnabled).toBe(true)
    expect(parsed.defaultPreset).toBe('ptc')
    expect(parsed.presets).toEqual([
      { id: 'standard', order: 1, builtIn: true },
      { id: 'chat', order: 2, builtIn: true },
      { id: 'ptc', order: 3, builtIn: true },
      {
        id: 'redteam',
        name: 'Red Team',
        description: 'Security auditing toolset.',
        order: 10,
        builtIn: false,
      },
    ])
    expect(parsed.rows.map((row) => row.name)).toContain('@deepseek-ai/dsh-hmr')
  })

  it('quotes preset ids in presetPatch so arbitrary strings cannot inject extra YAML rows', () => {
    expect(presetPatch(null)).toBe('')
    expect(presetPatch('   ')).toBe('')
    const safe = presetPatch('ptc')
    expect(parseDocument(safe).toJS()).toEqual([
      { id: 'agent-preset-registry', config: { default: 'ptc' } },
    ])
    const hostile = presetPatch('x\n- insert:\n  - name: evil')
    expect(parseDocument(hostile).toJS()).toEqual([
      { id: 'agent-preset-registry', config: { default: 'x\n- insert:\n  - name: evil' } },
    ])
  })

  it('updates presetsStamp when profile patch, home patch, or installed bundle patch changes', async () => {
    const home = await makeTempDir('kettu-dsh-stamp-')
    const profileDir = path.join(home, 'profiles', 'sdk-preset')
    const bundleDir = path.join(profileDir, 'node_modules', '@local', 'custom-preset')
    await mkdir(bundleDir, { recursive: true })
    await writeFile(
      path.join(profileDir, 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-sdk-preset',
        dependencies: { '@local/custom-preset': '1.0.0' },
        dsh: {
          profile: {
            bundles: [
              '@deepseek-ai/dsh-base',
              '@deepseek-ai/dsh-sdk-preset',
              '@local/custom-preset',
            ],
          },
        },
      }),
    )
    await writeFile(
      path.join(bundleDir, 'package.json'),
      JSON.stringify({ name: '@local/custom-preset', version: '1.0.0' }),
    )
    await writeFile(path.join(bundleDir, 'cordis.patch.yml'), '- insert: []\n')

    const before = await presetsStamp(home, 'sdk-preset')
    await writeFile(path.join(bundleDir, 'cordis.patch.yml'), '- insert:\n  - id: preset-custom\n')
    const afterBundleEdit = await presetsStamp(home, 'sdk-preset')
    expect(afterBundleEdit).not.toBe(before)

    await writeFile(path.join(home, 'cordis.patch.yml'), '- id: agent-preset-registry\n')
    const afterHomeEdit = await presetsStamp(home, 'sdk-preset')
    expect(afterHomeEdit).not.toBe(afterBundleEdit)
  })
})
