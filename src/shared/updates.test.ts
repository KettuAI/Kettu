import { describe, expect, it } from 'vitest'
import {
  compareReleaseVersions,
  isAdjacentPatchUpgrade,
  isPrereleaseVersion,
  normalizeReleaseVersion,
  releaseCompareUrl,
  releaseUrl,
} from './updates'

describe('updates semver and range helpers', () => {
  it('compares stable, prerelease, and prefixed semver versions accurately', () => {
    expect(compareReleaseVersions('0.1.54', '0.1.59')).toBeLessThan(0)
    expect(compareReleaseVersions('v0.1.59', '0.1.59')).toBe(0)
    expect(compareReleaseVersions('0.2.0', '0.1.99')).toBeGreaterThan(0)
    expect(compareReleaseVersions('0.2.0-beta.1', '0.2.0')).toBeLessThan(0)
    expect(compareReleaseVersions('0.2.0-beta.2', '0.2.0-beta.10')).toBeLessThan(0)
    expect(Number.isNaN(compareReleaseVersions('invalid', '0.1.59'))).toBe(true)
  })

  it('detects adjacent patch upgrades only when intermediate stable versions cannot exist', () => {
    expect(isAdjacentPatchUpgrade('0.1.58', '0.1.59')).toBe(true)
    expect(isAdjacentPatchUpgrade('v0.1.58', 'v0.1.59')).toBe(true)
    expect(isAdjacentPatchUpgrade('0.1.57', '0.1.59')).toBe(false)
    expect(isAdjacentPatchUpgrade('0.1.59', '0.1.59')).toBe(false)
    expect(isAdjacentPatchUpgrade('0.1.59', '0.1.58')).toBe(false)
    expect(isAdjacentPatchUpgrade('0.1.59', '0.2.0')).toBe(false)
    expect(isAdjacentPatchUpgrade('0.1.58-beta.1', '0.1.59')).toBe(false)
    expect(isAdjacentPatchUpgrade('0.1.58', '0.1.59-rc.1')).toBe(false)
  })

  it('normalizes versions and builds canonical release and compare URLs', () => {
    expect(normalizeReleaseVersion('v0.1.59')).toBe('0.1.59')
    expect(normalizeReleaseVersion('../etc/passwd')).toBeNull()
    expect(isPrereleaseVersion('0.2.0-rc.1')).toBe(true)
    expect(isPrereleaseVersion('0.1.59')).toBe(false)
    expect(releaseUrl('v0.1.59')).toBe('https://github.com/KettuAI/Kettu/releases/tag/v0.1.59')
    expect(releaseCompareUrl('v0.1.54', '0.1.59')).toBe(
      'https://github.com/KettuAI/Kettu/compare/v0.1.54...v0.1.59',
    )
  })
})
