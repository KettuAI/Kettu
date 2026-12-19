// Daemon CLI formatting helpers for `kettu sync` subcommands.

import {
  CONFIG_SYNC_CORE_DOMAINS,
  CONFIG_SYNC_OPTIONAL_KEYS,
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
