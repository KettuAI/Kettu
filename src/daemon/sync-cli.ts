// Daemon CLI formatting helpers for `kettu sync` subcommands.

import {
  CONFIG_SYNC_CORE_DOMAINS,
  CONFIG_SYNC_OPTIONAL_KEYS,
  OFFICIAL_SYNC_BACKEND_ID,
  isConfiguredSyncBackendAvailable,
  type ConfigSyncRecoveryCodeResult,
  type ConfigSyncState,
} from '@shared/config-sync'

/** Formats a byte count into a short human-readable string for CLI output. */
export function formatSyncBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

/** Formats the full `kettu sync [status]` terminal report. */
export function syncStatusReport(state: ConfigSyncState): string {
  const lines: string[] = []
  const backend = state.availableBackends.find((item) => item.id === state.backendId)
  const backendLabel = backend
    ? backend.disabled
      ? `${backend.name} (${backend.id}, unavailable${backend.unavailableReason ? `: ${backend.unavailableReason}` : ''})`
      : `${backend.name} (${backend.id})`
    : `${state.backendId} (unavailable)`
  const quotaText =
    state.quotaBytes !== null && state.quotaBytes > 0
      ? `${formatSyncBytes(state.usedBytes)} / ${formatSyncBytes(state.quotaBytes)}`
      : formatSyncBytes(state.usedBytes)

  lines.push(`Cloud sync: ${state.enabled ? 'on' : 'off'} (${state.status})`)
  lines.push(`Backend:    ${backendLabel}`)
  if (state.availableBackends.length > 1) {
    lines.push(
      `Available:  ${state.availableBackends
        .map((item) =>
          item.disabled
            ? `${item.id} (unavailable${item.unavailableReason ? `: ${item.unavailableReason}` : ''})`
            : item.id,
        )
        .join(', ')}`,
    )
  }
  lines.push(`Plan:       ${state.plan}`)
  lines.push(
    `Master key: ${state.keyInitialized ? (state.keyFingerprint ?? 'initialized') : 'not initialized'}`,
  )
  lines.push(`Vault gen:  ${state.vaultGeneration}`)
  lines.push(`Storage:    ${quotaText}`)
  if (state.lastSyncAt) {
    lines.push(`Last sync:  ${new Date(state.lastSyncAt).toISOString()}`)
  }
  if (state.error) {
    lines.push(`Last error: ${state.error}`)
  }

  lines.push(
    `Policies:   auto-trust-handoff=${state.autoTrustPairedKeyHandoff ? 'on' : 'off'}, ` +
      `executable-gate=${state.requireExecutableGate ? 'on' : 'off'}, ` +
      `relay-push=${state.relayPushEnabled ? 'on' : 'off'}`,
  )

  const enabledCore = CONFIG_SYNC_CORE_DOMAINS.filter((d) => state.coreDomains[d])
  const disabledCore = CONFIG_SYNC_CORE_DOMAINS.filter((d) => !state.coreDomains[d])
  const enabledOptional = CONFIG_SYNC_OPTIONAL_KEYS.filter((d) => state.optionalDomains[d])
  const disabledOptional = CONFIG_SYNC_OPTIONAL_KEYS.filter((d) => !state.optionalDomains[d])

  lines.push(`Core on:    ${enabledCore.length > 0 ? enabledCore.join(', ') : '(none)'}`)
  if (disabledCore.length > 0) {
    lines.push(`Core off:   ${disabledCore.join(', ')}`)
  }
  lines.push(`Extra on:   ${enabledOptional.length > 0 ? enabledOptional.join(', ') : '(none)'}`)
  if (disabledOptional.length > 0) {
    lines.push(`Extra off:  ${disabledOptional.join(', ')}`)
  }

  if (state.pendingApprovals.length > 0) {
    lines.push(`Pending approvals: ${state.pendingApprovals.length}`)
  }
  if (state.conflicts.length > 0) {
    lines.push(`Conflicts:  ${state.conflicts.length}`)
  }
  if (state.onlinePeers.length > 0) {
    lines.push(
      `Online peers: ${state.onlinePeers.map((peer) => `${peer.name} (${peer.hostId})`).join(', ')}`,
    )
  }

  if (!state.keyInitialized) {
    lines.push('')
    lines.push('Next steps:')
    lines.push('  kettu sync init                Create a new E2EE master key and start syncing')
    lines.push(
      '  kettu sync restore <code>      Restore an existing master key from your recovery code',
    )
    if (state.onlinePeers.length > 0) {
      lines.push(
        '  kettu sync handoff [host-id]   Pull the master key from an online paired computer',
      )
    }
  } else if (state.status === 'generation_mismatch') {
    lines.push('')
    lines.push('Next steps:')
    lines.push('  kettu sync now --accept-reset  Accept the remote vault generation and re-sync')
  } else if (!isConfiguredSyncBackendAvailable(state)) {
    lines.push('')
    lines.push('Next steps:')
    lines.push(
      '  kettu sync backend <id>        Switch to an available sync storage backend or re-enable the plugin',
    )
  }

  return `${lines.join('\n')}\n`
}

/** Formats output for `kettu sync init` including the one-time recovery code. */
export function syncInitReport(
  state: ConfigSyncState,
  recovery: ConfigSyncRecoveryCodeResult,
): string {
  const lines = [
    'Initialized E2EE cloud sync with a new 256-bit master key.',
    '',
    'Save this recovery code in a password manager. Kettu cannot recover it for you:',
    `  ${recovery.recoveryCode}`,
    `  Fingerprint: ${recovery.fingerprint}`,
    '',
    syncStatusReport(state).trimEnd(),
  ]
  return `${lines.join('\n')}\n`
}

function syncBlockerReason(
  state: ConfigSyncState,
  options: { requireEnabled: boolean },
): string | null {
  if (!isConfiguredSyncBackendAvailable(state)) {
    return state.error ?? `Sync storage backend "${state.backendId}" is unavailable.`
  }
  if (state.backendId === OFFICIAL_SYNC_BACKEND_ID && state.plan === 'signedOut') {
    if (state.cloudOff) {
      return 'Kettu cloud services are off; enable cloud services or switch backends with `kettu sync backend <id>`.'
    }
    if (!state.keyInitialized) {
      return 'Not signed in to a Kettu account and no sync master key is initialized. Run `kettu login` (or switch backends with `kettu sync backend <id>`) and `kettu sync init` / `restore` / `handoff`.'
    }
    return 'Not signed in to a Kettu account. Run `kettu login` or switch backends with `kettu sync backend <id>`.'
  }
  if (!state.keyInitialized || state.status === 'locked') {
    return 'Sync is locked because no master key is initialized. Run `kettu sync init`, `kettu sync restore <code>`, or `kettu sync handoff`.'
  }
  if (options.requireEnabled && (!state.enabled || state.status === 'disabled')) {
    return 'Cloud sync is turned off. Run `kettu sync on` first.'
  }
  if (state.status === 'pro_required') {
    return 'Cloud sync requires an eligible Kettu plan for this backend.'
  }
  if (state.status === 'generation_mismatch') {
    return (
      state.error ??
      'Remote vault generation mismatch. Run `kettu sync now --accept-reset` to accept the remote vault reset.'
    )
  }
  if (state.status === 'error') {
    return state.error ?? 'Cloud sync failed.'
  }
  return null
}

/** Returns why `kettu sync now` could not run a sync, or null when it succeeded. */
export function syncNowFailureReason(state: ConfigSyncState): string | null {
  return syncBlockerReason(state, { requireEnabled: true })
}

/** Returns a warning for `kettu sync on` when sync is enabled but cannot run yet. */
export function syncEnabledWarning(state: ConfigSyncState): string | null {
  return syncBlockerReason(state, { requireEnabled: false })
}

/** Prints the `kettu sync now` status report, logs any blocker to stderr, and returns exit code. */
export function reportSyncNow(
  state: ConfigSyncState,
  io: { write(text: string): void; error(message: string): void },
): number {
  io.write(syncStatusReport(state))
  const failure = syncNowFailureReason(state)
  if (failure) {
    io.error(failure)
    return 1
  }
  return 0
}

/** Prints the `kettu sync on|off` status report, warns if enabling cannot sync yet, and exits 0. */
export function reportSyncSetEnabled(
  enabled: boolean,
  state: ConfigSyncState,
  io: { write(text: string): void; warn(message: string): void },
): number {
  io.write(syncStatusReport(state))
  if (enabled) {
    const warning = syncEnabledWarning(state)
    if (warning) io.warn(warning)
  }
  return 0
}
