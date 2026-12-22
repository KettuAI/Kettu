// Detects fatal Rust/Tokio runtime panics on `codex app-server` stderr that leave the OS process
// alive while permanently halting its async I/O driver and JSON-RPC loop.

import { stripAnsi } from '../exit-reason'

const FATAL_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
  {
    pattern: /unexpected error when polling the I\/O driver/i,
    reason: 'Tokio I/O driver panicked',
  },
  {
    pattern:
      /panicked at [^\n]*tokio[^\n]*(?:runtime[\\/]io[\\/]driver\.rs|runtime[\\/]scheduler[\\/]|runtime[\\/]time[\\/]wheel)/i,
    reason: 'Tokio runtime panicked',
  },
  {
    pattern: /^fatal runtime error:/im,
    reason: 'fatal runtime error',
  },
]

/**
 * Returns a concise fatal reason when rolling `codex app-server` stderr shows an unrecoverable
 * Rust/Tokio runtime panic, or `null` for routine logs and non-fatal MCP worker errors.
 */
export function codexFatalRuntimeStderr(stderr: string): string | null {
  if (!stderr) return null
  const normalized = stripAnsi(stderr)
  for (const { pattern, reason } of FATAL_PATTERNS) {
    if (pattern.test(normalized)) return reason
  }
  return null
}
