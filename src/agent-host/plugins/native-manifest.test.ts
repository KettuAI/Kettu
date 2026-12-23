import { describe, expect, it } from 'vitest'
import { PROGRAM_BYTES } from '@shared/plugin-native'
import { folderPaths, parsePrograms } from './native-manifest'

const SOURCE = 'https://github.com/bea/pulse'
const RELEASE = `${SOURCE}/releases/download/v1.2.0`

const program = (extra: Record<string, unknown> = {}) => ({
  platform: 'linux',
  arch: 'x64',
  url: `${RELEASE}/pulse-linux-x64.tar.gz`,
  sha256: 'ab'.repeat(32),
  size: 4_183_040,
  run: 'pulse/pulse',
  ...extra,
})

function read(native: unknown): { read: ReturnType<typeof parsePrograms>; warnings: string[] } {
  const warnings: string[] = []
  return { read: parsePrograms(native, 'native', warnings), warnings }
}

const one = (extra: Record<string, unknown>) =>
  read({ source: SOURCE, programs: [program(extra)] }).read!.programs[0]!

describe('the programs a manifest names', () => {
  it('are read with what is left out filled in', () => {
    expect(read({ source: SOURCE, programs: [program()] })).toEqual({
      read: { source: SOURCE, start: 'demand', headless: false, programs: [program()] },
      warnings: [],
    })
    const plain = one({ url: `${RELEASE}/pulse`, run: undefined })
    expect(plain).toMatchObject({ url: `${RELEASE}/pulse`, run: null })
  })

  it('leave the form of the official plugins as it was', () => {
    for (const value of [true, { id: 'x' }, undefined, null]) expect(read(value).read).toBeNull()
  })

  it('come from a release of the source and from nowhere else', () => {
    for (const url of [
      'https://github.com/other/pulse/releases/download/v1/pulse.zip',
      'https://github.com/Bea/pulse/releases/download/v1/pulse.zip',
      'http://github.com/bea/pulse/releases/download/v1/pulse.zip',
      'https://github.com.evil.example/bea/pulse/releases/download/v1/pulse.zip',
      'https://evil.example/https://github.com/bea/pulse/releases/download/v1/pulse.zip',
      `${SOURCE}/releases/latest/download/pulse.zip`,
      `${SOURCE}/archive/refs/tags/v1.zip`,
      `${RELEASE}/../../../../other/pulse/releases/download/v1/pulse.zip`,
      `${RELEASE}/%2e%2e/pulse.zip`,
      `${RELEASE}/pulse.zip?raw=1`,
      `${RELEASE}/pulse.zip#top`,
      `${RELEASE}/`,
      `${RELEASE}//pulse.zip`,
      `${SOURCE}/releases/download/pulse.zip`,
      `${RELEASE}/pulse zip.zip`,
      `${RELEASE}\\pulse.zip`,
      7,
    ]) {
      expect(() => one({ url }), String(url)).toThrow(/release/)
    }
    // A tag with a slash is written either way.
    for (const tag of ['app/v1', 'app%2Fv1']) {
      const url = `${SOURCE}/releases/download/${tag}/pulse.zip`
      expect(one({ url, run: 'pulse' })).toMatchObject({ url })
    }
  })

  it('are built from a repository on GitHub, named once and plainly', () => {
    for (const source of [
      undefined,
      'https://github.com/bea',
      'https://github.com/bea/pulse/',
      'https://github.com/bea/pulse.git',
      'https://github.com/bea/pulse/tree/main',
      'https://github.com/bea/..',
      'https://gitlab.com/bea/pulse',
      'http://github.com/bea/pulse',
      'https://user@github.com/bea/pulse',
    ]) {
      expect(() => read({ source, programs: [program()] }), String(source)).toThrow(/source/)
    }
  })

  it('have the hash and the size of the file', () => {
    for (const sha256 of ['AB'.repeat(32), 'ab'.repeat(31), '', undefined]) {
      expect(() => one({ sha256 })).toThrow(/sha256/)
    }
    for (const size of [0, -1, 1.5, '12', undefined]) expect(() => one({ size })).toThrow(/size/)
    expect(() => one({ size: PROGRAM_BYTES + 1 })).toThrow(/200 MB/)
    expect(one({ size: PROGRAM_BYTES })).toMatchObject({ size: PROGRAM_BYTES })
  })

  it('start what is inside the archive, by a path that stays there', () => {
    for (const run of [
      '../pulse',
      'bin/../../pulse',
      '/usr/bin/env',
      './pulse',
      'bin//pulse',
      'bin/',
      'C:/pulse.exe',
      'bin\\pulse',
      'pu\0lse',
      'pulse\u202exe.sh',
      '',
      'a'.repeat(301),
    ]) {
      expect(() => one({ run }), JSON.stringify(run)).toThrow(/run/)
    }
    expect(() => one({ run: undefined })).toThrow(/needs run/)
    expect(() => one({ url: `${RELEASE}/pulse.TAR.GZ`, run: undefined })).toThrow(/needs run/)
    for (const file of ['pulse', 'pulse.tgz', 'pulse.exe']) {
      expect(() => one({ url: `${RELEASE}/${file}`, run: 'pulse' }), file).toThrow(/no run/)
    }
  })

  it('are an app on macOS, and each for a computer of its own', () => {
    const mac = { platform: 'darwin', url: `${RELEASE}/pulse.zip` }
    expect(one({ ...mac, run: 'Pulse.app' })).toMatchObject({ run: 'Pulse.app' })
    expect(one({ ...mac, arch: 'universal', run: 'x/Pulse.app' })).toMatchObject({
      arch: 'universal',
    })
    expect(() => one({ ...mac, run: 'Pulse.app/Contents/MacOS/pulse' })).toThrow(/\.app/)
    expect(() => one({ ...mac, run: 'Pulse.app/Contents/Helper.app' })).toThrow(/\.app/)
    expect(() => one({ ...mac, run: 'bin/.app' })).toThrow(/\.app/)
    expect(() => one({ ...mac, url: `${RELEASE}/pulse`, run: undefined })).toThrow(/\.app/)
    expect(() => one({ arch: 'universal' })).toThrow(/arch/)
    expect(() => one({ platform: 'freebsd' })).toThrow(/platform/)
    expect(() => read({ source: SOURCE, programs: [program(), program()] })).toThrow(/linux x64/)
    for (const programs of [[], {}, 'pulse', Array.from({ length: 10 }, () => program())]) {
      expect(() => read({ source: SOURCE, programs })).toThrow(/programs/)
    }
  })

  it('may be a file of the folder, and not that and a download at once', () => {
    const local = { platform: 'linux', arch: 'x64', path: './build/pulse' }
    const folder = (extra: object) =>
      read({ source: SOURCE, programs: [{ ...local, ...extra }] }).read!.programs[0]
    expect(folder({})).toEqual({
      platform: 'linux',
      arch: 'x64',
      path: 'build/pulse',
      run: null,
    })
    expect(() => folder({ url: `${RELEASE}/pulse` })).toThrow(/path/)
    for (const path of ['../pulse', '/usr/bin/env', 'a/../../b', '', 3]) {
      expect(() => folder({ path }), String(path)).toThrow(/path/)
    }
    const manifest = JSON.stringify({
      extensions: { 'sh.kettu': { native: { programs: [local, program()] } } },
    })
    expect(folderPaths(manifest)).toEqual(['build/pulse'])
    expect(folderPaths('{')).toEqual([])
  })

  it('come with a note for a field that is not known', () => {
    const { warnings } = read({
      source: SOURCE,
      args: ['--fast'],
      programs: [program({ sha512: 'x' })],
    })
    expect(warnings.map((text) => /args|sha512/.exec(text)?.[0])).toEqual(['args', 'sha512'])
  })
})
