// Shared pure install-state predicates for harnesses so the Settings > Harnesses list page,
// harness detail page, and problem/start checks agree on whether a harness is installed on disk.

import type { AgentStatus, HarnessReason } from './agent-host'

export type HarnessInstallStatus = Pick<
  AgentStatus,
  | 'state'
  | 'uninstalled'
  | 'reason'
  | 'detail'
  | 'package'
  | 'cli'
  | 'release'
  | 'binaryOverride'
  | 'binaryCommand'
  | 'binaryPath'
>

export function isInstalled(status: Pick<AgentStatus, 'state'>): boolean {
  return !['not-installed', 'node-missing', 'node-outdated'].includes(status.state)
}

/** Its harness's program is on the machine, even one that cannot run yet, such as a too old one. */
export function hasProgram(status: Pick<AgentStatus, 'state' | 'cli'>): boolean {
  return isInstalled(status) || !!status.cli?.installed
}

/**
 * Ready to install but not installed: the adapter Kettu installs into its data folder, or the SDK
 * while the user's own CLI is missing too.
 */
export function awaitsPackage(status: Pick<AgentStatus, 'state' | 'package' | 'cli'>): boolean {
  const pkg = status.package
  return (
    !!pkg && !pkg.installed && status.state === 'available' && !(pkg.isSdk && status.cli?.installed)
  )
}

/**
 * Whether the agent can run on its harness right now: its harness is installed on disk, not marked
 * uninstalled, and not a package harness still awaiting installation.
 */
export function isRunnableHarness(
  status: Pick<AgentStatus, 'state' | 'uninstalled' | 'package' | 'cli'>,
): boolean {
  return isInstalled(status) && !status.uninstalled && !awaitsPackage(status)
}

/** The reason an older host, which names none, says only by its state and its program. */
function olderReason(status: Pick<AgentStatus, 'state' | 'cli' | 'detail'>): HarnessReason {
  if (status.state !== 'not-installed')
    return { kind: 'needs-node', minimum: null, installed: null }
  const installed = status.cli?.installed
  const problem = installed?.problem
  if (problem?.kind === 'too-old') {
    return { kind: 'too-old', minimum: problem.minimum, installed: installed?.version ?? null }
  }
  if (problem) return { kind: 'cannot-run', why: status.detail ?? '' }
  return { kind: 'not-installed' }
}

/** Why the harness cannot run, or null when it can. */
export function harnessReason(
  status: Pick<AgentStatus, 'state' | 'uninstalled' | 'reason' | 'detail' | 'package' | 'cli'>,
): HarnessReason | null {
  // Present an uninstalled harness uniformly as not installed without an intermediate state.
  if (status.uninstalled) return { kind: 'not-installed' }
  switch (status.state) {
    case 'not-installed':
    case 'node-missing':
    case 'node-outdated':
      return status.reason ?? olderReason(status)
  }
  // Kettu's own package is not in its data folder yet.
  return awaitsPackage(status) ? { kind: 'not-installed' } : null
}

/**
 * Its program, Kettu's install of it, or a custom binary override is on the machine, even one that
 * cannot run yet, such as a CLI too old or a package waiting for Node.js. Uninstalled harnesses
 * and package-mode harnesses still awaiting installation return false.
 */
export function programHere(status: HarnessInstallStatus): boolean {
  if (status.uninstalled) return false
  if (status.binaryOverride?.trim()) return true
  if (awaitsPackage(status)) return false
  if (status.cli?.installed) return true

  const kind = harnessReason(status)?.kind
  if (status.package) {
    if (!status.package.installed) {
      return !!status.release && kind !== 'not-installed' && kind !== 'no-version'
    }
    if (isInstalled(status)) return true
    return !!kind && kind !== 'not-installed' && kind !== 'no-version'
  }

  if (isInstalled(status)) {
    // A binary harness with no CLI, release, override, or resolved binaryPath is not on disk.
    if (status.binaryCommand && status.binaryPath === null && !status.release) return false
    return true
  }
  return !!status.release && !!kind && kind !== 'not-installed' && kind !== 'no-version'
}

/**
 * Unified install-state check shared by the Settings > Harnesses list page and detail page.
 * True only when an installed package, CLI, release, binary on PATH, or custom binaryOverride is
 * present on disk and the harness is not marked uninstalled.
 */
export function isHarnessInstalled(status: HarnessInstallStatus): boolean {
  return programHere(status)
}
