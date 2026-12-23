import { describe, expect, it } from 'vitest'
import { parseListedNative } from './market-native'

const SOURCE = 'https://github.com/bea/pulse'
const build = {
  commit: 'c'.repeat(40),
  run: 'https://github.com/Bea/Pulse/actions/runs/7/attempts/1',
  workflow: { path: '.github/workflows/release.yml', ref: 'refs/tags/v1' },
  trigger: 'push',
  hosted: true,
}
const program = {
  platform: 'darwin',
  arch: 'arm64',
  url: `${SOURCE}/releases/download/v1/pulse.zip`,
  sha256: 'ab'.repeat(32),
  size: 5,
  run: 'Pulse.app',
  build,
}
const native = (over: object = {}, of: object = {}, from: object = {}) => ({
  source: SOURCE,
  start: 'auto',
  headless: false,
  programs: [{ ...program, ...of, build: { ...build, ...from } }],
  ...over,
})

describe('the programs of a listing', () => {
  it('are read with the build each came from', () => {
    expect(parseListedNative(native())).toEqual({ native: native() })
    const plain = parseListedNative(native({}, { run: undefined }))
    expect(plain.native?.programs[0]?.run).toBeNull()
  })

  it('are left out whole when any of it cannot be trusted', () => {
    for (const bad of [
      null,
      [],
      native({ source: 'https://github.com.evil.example/bea/pulse' }),
      native({ source: `${SOURCE}/tree` }),
      native({ programs: [] }),
      native({ programs: [program, null] }),
      native({}, { platform: 'plan9' }),
      native({}, { url: 'https://evil.example/pulse.zip' }),
      native({}, { sha256: 'x' }),
      native({}, { size: 0 }),
      native({}, {}, { run: 'https://evil.example/actions/runs/7' }),
      native({}, {}, { run: 'javascript:alert(1)' }),
      native({}, {}, { run: `${SOURCE}/actions/runs/../../releases` }),
      native({}, {}, { commit: 'main' }),
      native({}, {}, { workflow: { path: 'a\u202eb.yml', ref: 'x' } }),
    ]) {
      expect(parseListedNative(bad), JSON.stringify(bad)).toEqual({})
    }
  })

  it('say a build ran on GitHub only when it is sure', () => {
    for (const hosted of [false, undefined, 'true', 1]) {
      const read = parseListedNative(native({}, {}, { hosted }))
      expect(read.native?.programs[0]?.build.hosted).toBe(false)
    }
  })
})
