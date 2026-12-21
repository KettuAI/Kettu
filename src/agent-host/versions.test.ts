import { describe, expect, it } from 'vitest'
import {
  compareVersions,
  highestVersion,
  isVersion,
  normalizeVersion,
  versionAtLeast,
} from './versions'

describe('versionAtLeast', () => {
  it('ignores git commit build-hash suffixes on CalVer dates (#8402)', () => {
    for (const baseline of ['2026.10.22-27dcf5f', '2026.10.22']) {
      expect(versionAtLeast('2026.10.22-27dcf5f', baseline)).toBe(true)
      expect(versionAtLeast('2026.10.22-1f9e8d7', baseline)).toBe(true)
      expect(versionAtLeast('2026.10.22-9999999', baseline)).toBe(true)
      expect(versionAtLeast('2026.10.22-0000000', baseline)).toBe(true)
      expect(versionAtLeast('2026.10.22-aaaaaaa', baseline)).toBe(true)
      expect(versionAtLeast('2026.10.22', baseline)).toBe(true)
      expect(versionAtLeast('2026.10.23-0000000', baseline)).toBe(true)
      expect(versionAtLeast('2026.11.13-eacade1', baseline)).toBe(true)
      expect(versionAtLeast('2026.10.21-fffffff', baseline)).toBe(false)
      expect(versionAtLeast('2026.10.21', baseline)).toBe(false)
    }
  })

  it('handles zero-padded CalVer dates, longer/uppercase hashes, v-prefixes, and build metadata', () => {
    expect(versionAtLeast('2026.01.05-1f9e8d7', '2026.01.05-27dcf5f')).toBe(true)
    expect(versionAtLeast('2026.01.05-1f9e8d7', '2026.01.05')).toBe(true)
    expect(versionAtLeast('2026.01.05', '2026.01.05-27dcf5f')).toBe(true)
    expect(versionAtLeast('2026.01.04-fffffff', '2026.01.05-0000000')).toBe(false)
    expect(versionAtLeast('2026.12.04', '2026.10.22-27dcf5f')).toBe(true)
    expect(versionAtLeast('v2026.10.22-1F9E8D7', '2026.10.22-27dcf5f')).toBe(true)
    expect(versionAtLeast(' 2026.10.22-27dcf5f89a1b+dirty ', '2026.10.22-27dcf5f')).toBe(true)
    expect(
      versionAtLeast('2026.10.22-0123456789abcdef0123456789abcdef01234567', '2026.10.22-27dcf5f'),
    ).toBe(true)
  })

  it('keeps standard semver prerelease precedence intact', () => {
    expect(versionAtLeast('1.2.3-beta.1', '1.2.3')).toBe(false)
    expect(versionAtLeast('1.2.3', '1.2.3-beta.1')).toBe(true)
    expect(versionAtLeast('1.2.3-alpha.1', '1.2.3-beta.1')).toBe(false)
    expect(versionAtLeast('1.2.3-beta.2', '1.2.3-beta.1')).toBe(true)
    expect(versionAtLeast('1.2.3-rc.1', '1.2.3-rc.2')).toBe(false)
    expect(versionAtLeast('1.2.3-1', '1.2.3-2')).toBe(false)
    expect(versionAtLeast('1.2.3-1', '1.2.3-alpha')).toBe(false)
    expect(versionAtLeast('0.3.0-rc.2', '0.3.0')).toBe(false)
    expect(versionAtLeast('1.2.3+build.1', '1.2.3')).toBe(true)
    // Non-CalVer versions with hex-looking prereleases remain prereleases.
    expect(versionAtLeast('1.2.3-1f9e8d7', '1.2.3')).toBe(false)
    expect(versionAtLeast('1.2.3-1f9e8d7', '1.2.3-27dcf5f')).toBe(false)
    // Real prereleases on CalVer dates stay below the release date.
    expect(versionAtLeast('2026.10.22-beta.1', '2026.10.22')).toBe(false)
    expect(versionAtLeast('2026.10.22-beta.1', '2026.10.22-27dcf5f')).toBe(false)
    expect(versionAtLeast('2026.10.22-27dcf5f', '2026.10.22-beta.1')).toBe(true)
  })

  it('handles non-semver baselines and missing versions', () => {
    expect(versionAtLeast('26.10.27 (3893.5)', '26.10.27 (3893.5)')).toBe(true)
    expect(versionAtLeast('26.10.27 (3893.6)', '26.10.27 (3893.5)')).toBe(true)
    expect(versionAtLeast('26.10.27 (3893.4)', '26.10.27 (3893.5)')).toBe(false)
    expect(versionAtLeast('3000.12.1', '3000.11.228')).toBe(true)
    expect(versionAtLeast('3000.11.200', '3000.11.228')).toBe(false)
    expect(versionAtLeast(null, '2026.10.22')).toBe(false)
    expect(versionAtLeast(undefined, '2026.10.22')).toBe(false)
    expect(versionAtLeast('', '2026.10.22')).toBe(false)
    expect(versionAtLeast('custom', 'custom')).toBe(true)
    expect(versionAtLeast('other', 'custom')).toBe(false)
  })
})

describe('compareVersions, isVersion, normalizeVersion, highestVersion', () => {
  it('preserves strict npm semver ordering in compareVersions and highestVersion', () => {
    expect(compareVersions('1.2.3-beta.1', '1.2.3')).toBeLessThan(0)
    expect(compareVersions('1.2.3-alpha.1', '1.2.3-beta.1')).toBeLessThan(0)
    expect(compareVersions('v1.2.3', '1.2.3')).toBe(0)
    expect(compareVersions('2026.10.22-1f9e8d7', '2026.10.22-27dcf5f')).toBeLessThan(0)
    expect(isVersion('1.2.3-beta.1')).toBe(true)
    expect(isVersion('v1.2.3')).toBe(false)
    expect(normalizeVersion(' v1.2.3-beta.1 ')).toBe('1.2.3-beta.1')
    expect(highestVersion(['1.2.3-beta.1', '1.2.3', '1.2.2'])).toBe('1.2.3')
  })
})
