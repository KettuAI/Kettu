import { describe, expect, it } from 'vitest'
import {
  awaitsPackage,
  harnessReason,
  isHarnessInstalled,
  isRunnableHarness,
  programHere,
  type HarnessInstallStatus,
} from './harness-install-state'

function makeStatus(overrides: Partial<HarnessInstallStatus> = {}): HarnessInstallStatus {
  return {
    state: 'not-installed',
    uninstalled: false,
    reason: { kind: 'not-installed' },
    detail: null,
    package: null,
    cli: null,
    release: null,
    binaryOverride: null,
    binaryCommand: null,
    binaryPath: null,
    ...overrides,
  }
}

describe('harness install state (#4400)', () => {
  it('treats uninstalled package-mode harnesses (such as Factory Droid) as not installed', () => {
    const droid = makeStatus({
      state: 'available',
      reason: null,
      package: { name: 'droid', version: '0.251.0', installed: false },
    })

    expect(awaitsPackage(droid)).toBe(true)
    expect(harnessReason(droid)).toEqual({ kind: 'not-installed' })
    expect(programHere(droid)).toBe(false)
    expect(isHarnessInstalled(droid)).toBe(false)
  })

  it('keeps an uninstalled package-mode harness not installed while installing or failed', () => {
    const installing = makeStatus({
      state: 'installing',
      reason: null,
      package: { name: 'droid', version: '0.251.0', installed: false },
    })
    const failed = makeStatus({
      state: 'failed',
      reason: null,
      detail: 'npm install failed',
      package: { name: 'droid', version: '0.251.0', installed: false },
    })

    expect(programHere(installing)).toBe(false)
    expect(isHarnessInstalled(installing)).toBe(false)
    expect(programHere(failed)).toBe(false)
    expect(isHarnessInstalled(failed)).toBe(false)
  })

  it('treats an uninstalled package-mode harness with missing Node.js or npm as not installed', () => {
    const needsNode = makeStatus({
      state: 'node-missing',
      reason: { kind: 'needs-node', minimum: '22', installed: null },
      package: { name: 'droid', version: '0.251.0', installed: false },
    })
    const needsNpm = makeStatus({
      state: 'not-installed',
      reason: { kind: 'needs-npm' },
      package: { name: 'droid', version: '0.251.0', installed: false },
    })
    const noVersion = makeStatus({
      state: 'not-installed',
      reason: { kind: 'no-version' },
      package: { name: 'droid', version: '', installed: false },
    })

    expect(isHarnessInstalled(needsNode)).toBe(false)
    expect(isHarnessInstalled(needsNpm)).toBe(false)
    expect(isHarnessInstalled(noVersion)).toBe(false)
  })

  it('treats a package-mode harness as installed once its package is on disk', () => {
    const installed = makeStatus({
      state: 'available',
      reason: null,
      package: { name: 'droid', version: '0.251.0', installed: true },
    })
    const installedWaitingNode = makeStatus({
      state: 'node-outdated',
      reason: { kind: 'needs-node', minimum: '22', installed: '18.20.0' },
      package: { name: 'droid', version: '0.251.0', installed: true },
    })

    expect(awaitsPackage(installed)).toBe(false)
    expect(programHere(installed)).toBe(true)
    expect(isHarnessInstalled(installed)).toBe(true)
    expect(programHere(installedWaitingNode)).toBe(true)
    expect(isHarnessInstalled(installedWaitingNode)).toBe(true)
  })

  it('treats an SDK harness beside an installed user CLI as installed even before SDK install', () => {
    const claudeReady = makeStatus({
      state: 'available',
      reason: null,
      package: {
        name: '@anthropic-ai/claude-agent-sdk',
        version: '0.3.314',
        installed: false,
        isSdk: true,
      },
      cli: {
        command: 'claude',
        installed: {
          path: '/usr/local/bin/claude',
          version: '2.1.0',
          variable: null,
          problem: null,
        },
        method: 'script',
        update: null,
      },
    })
    const claudeOutdated = makeStatus({
      state: 'not-installed',
      reason: { kind: 'too-old', minimum: '2.0.0', installed: '1.0.0' },
      package: {
        name: '@anthropic-ai/claude-agent-sdk',
        version: '0.3.314',
        installed: false,
        isSdk: true,
      },
      cli: {
        command: 'claude',
        installed: {
          path: '/usr/local/bin/claude',
          version: '1.0.0',
          variable: null,
          problem: { kind: 'too-old', minimum: '2.0.0' },
        },
        method: 'npm',
        update: null,
      },
    })
    const claudeMissing = makeStatus({
      state: 'not-installed',
      reason: { kind: 'not-installed' },
      package: {
        name: '@anthropic-ai/claude-agent-sdk',
        version: '0.3.314',
        installed: false,
        isSdk: true,
      },
      cli: { command: 'claude', installed: null, method: null, update: null },
    })

    expect(awaitsPackage(claudeReady)).toBe(false)
    expect(isHarnessInstalled(claudeReady)).toBe(true)
    expect(isHarnessInstalled(claudeOutdated)).toBe(true)
    expect(isHarnessInstalled(claudeMissing)).toBe(false)
  })

  it('recognizes installed CLIs, Kettu releases, PATH binaries, and custom binary overrides', () => {
    const userCli = makeStatus({
      state: 'available',
      reason: null,
      cli: {
        command: 'codex',
        installed: {
          path: '/usr/local/bin/codex',
          version: '0.2.0',
          variable: null,
          problem: null,
        },
        method: 'brew',
        update: null,
      },
      binaryCommand: 'codex',
      binaryPath: '/usr/local/bin/codex',
    })
    const releaseArchive = makeStatus({
      state: 'available',
      reason: null,
      release: { version: '1.0.0', registry: true },
      binaryCommand: 'goose',
      binaryPath: '/Users/test/.kettu/adapters/goose/1.0.0/goose',
    })
    const uvxRelease = makeStatus({
      state: 'available',
      reason: null,
      release: { version: '0.1.45', registry: false },
    })
    const pathBinary = makeStatus({
      state: 'available',
      reason: null,
      binaryCommand: 'goose',
      binaryPath: '/usr/local/bin/goose',
    })
    const customOverrideRunnable = makeStatus({
      state: 'available',
      reason: null,
      binaryOverride: '/opt/custom/droid',
    })
    const customOverrideBroken = makeStatus({
      state: 'not-installed',
      reason: { kind: 'cannot-run', why: 'not executable' },
      package: { name: 'droid', version: '0.251.0', installed: false },
      binaryOverride: '/opt/custom/broken-droid',
    })

    expect(isHarnessInstalled(userCli)).toBe(true)
    expect(isHarnessInstalled(releaseArchive)).toBe(true)
    expect(isHarnessInstalled(uvxRelease)).toBe(true)
    expect(isHarnessInstalled(pathBinary)).toBe(true)
    expect(isHarnessInstalled(customOverrideRunnable)).toBe(true)
    expect(isHarnessInstalled(customOverrideBroken)).toBe(true)
  })

  it('treats missing binary/uvx harnesses and desktop-app PATH matches without override as not installed', () => {
    const missingBinary = makeStatus({
      state: 'not-installed',
      reason: { kind: 'not-installed' },
      binaryCommand: 'goose',
      binaryPath: null,
    })
    const desktopAppOnPath = makeStatus({
      state: 'not-installed',
      reason: { kind: 'cannot-run', why: 'desktop app' },
      binaryCommand: 'cursor-agent',
      binaryPath: null,
    })
    const missingUv = makeStatus({
      state: 'not-installed',
      reason: { kind: 'needs-uv', minimum: '0.6.0', installed: null },
    })
    const missingBinaryPath = makeStatus({
      state: 'failed',
      reason: null,
      binaryCommand: 'goose',
      binaryPath: null,
    })

    expect(isHarnessInstalled(missingBinary)).toBe(false)
    expect(isHarnessInstalled(desktopAppOnPath)).toBe(false)
    expect(isHarnessInstalled(missingUv)).toBe(false)
    expect(isHarnessInstalled(missingBinaryPath)).toBe(false)
  })

  it('always treats explicitly uninstalled harnesses as not installed, even with a stale binaryOverride', () => {
    const uninstalledWithOverride = makeStatus({
      state: 'not-installed',
      uninstalled: true,
      reason: { kind: 'not-installed' },
      binaryOverride: '/stale/path/droid',
      package: { name: 'droid', version: '0.251.0', installed: true },
      release: { version: '0.251.0', registry: true },
    })
    const uninstalledAvailable = makeStatus({
      state: 'available',
      uninstalled: true,
      reason: null,
      cli: {
        command: 'codex',
        installed: {
          path: '/usr/local/bin/codex',
          version: '0.2.0',
          variable: null,
          problem: null,
        },
        method: null,
        update: null,
      },
    })

    expect(harnessReason(uninstalledWithOverride)).toEqual({ kind: 'not-installed' })
    expect(programHere(uninstalledWithOverride)).toBe(false)
    expect(isHarnessInstalled(uninstalledWithOverride)).toBe(false)
    expect(programHere(uninstalledAvailable)).toBe(false)
    expect(isHarnessInstalled(uninstalledAvailable)).toBe(false)
  })

  it('ignores blank binaryOverride values', () => {
    const blankOverride = makeStatus({
      state: 'available',
      reason: null,
      package: { name: 'droid', version: '0.251.0', installed: false },
      binaryOverride: '   ',
    })

    expect(programHere(blankOverride)).toBe(false)
    expect(isHarnessInstalled(blankOverride)).toBe(false)
  })

  it('marks upgraded package harnesses awaiting install as non-runnable until installed (#6046)', () => {
    const awaitingUpgrade = makeStatus({
      state: 'available',
      reason: null,
      package: { name: '@deepseek-ai/dsh', version: '0.3.0-rc.2', installed: false },
    })
    const installedPackage = makeStatus({
      state: 'available',
      reason: null,
      package: { name: '@deepseek-ai/dsh', version: '0.3.0-rc.2', installed: true },
    })
    const sdkWithCli = makeStatus({
      state: 'available',
      reason: null,
      package: {
        name: '@anthropic-ai/claude-agent-sdk',
        version: '0.3.314',
        installed: false,
        isSdk: true,
      },
      cli: {
        command: 'claude',
        installed: {
          path: '/usr/local/bin/claude',
          version: '2.1.346',
          variable: null,
          problem: null,
        },
        method: 'script',
        update: null,
      },
    })
    const uninstalled = makeStatus({
      state: 'available',
      uninstalled: true,
      reason: null,
      package: { name: '@deepseek-ai/dsh', version: '0.3.0-rc.2', installed: true },
    })

    expect(awaitsPackage(awaitingUpgrade)).toBe(true)
    expect(harnessReason(awaitingUpgrade)).toEqual({ kind: 'not-installed' })
    expect(isRunnableHarness(awaitingUpgrade)).toBe(false)

    expect(awaitsPackage(installedPackage)).toBe(false)
    expect(harnessReason(installedPackage)).toBeNull()
    expect(isRunnableHarness(installedPackage)).toBe(true)

    expect(awaitsPackage(sdkWithCli)).toBe(false)
    expect(harnessReason(sdkWithCli)).toBeNull()
    expect(isRunnableHarness(sdkWithCli)).toBe(true)

    expect(isRunnableHarness(uninstalled)).toBe(false)
  })
})
