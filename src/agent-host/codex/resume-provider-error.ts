export type CodexResumeProviderError =
  { kind: 'missing'; modelProvider: string } | { kind: 'mismatch'; from: string; to: string }

const CODEX_MISSING_PROVIDER_RE =
  /model provider\s+["'`\u201c]?([^"'`\u201d\s,]+)["'`\u201d]?,?\s*which is no longer configured|model provider\s+["'`\u201c]?([^"'`\u201d\s,]+)["'`\u201d]?\s+is no longer configured/i

const CODEX_MISMATCH_PROVIDER_RE =
  /cannot change this thread['\u2019]s model provider from\s+["'`\u201c]?([^"'`\u201d\s]+)["'`\u201d]?\s+to\s+["'`\u201c]?([^"'`\u201d\s]+)["'`\u201d]?\s+on resume/i

/**
 * Parses Codex `thread/resume` failures caused by a missing `model_provider` definition or an
 * immutable `model_provider` mismatch (Codex 0.174+).
 */
export function parseCodexResumeProviderError(error: unknown): CodexResumeProviderError | null {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof error === 'object' && error !== null && 'message' in error
          ? String((error as { message: unknown }).message)
          : ''
  if (!message) return null
  const mismatch = CODEX_MISMATCH_PROVIDER_RE.exec(message)
  if (mismatch?.[1] && mismatch[2]) {
    return { kind: 'mismatch', from: mismatch[1].trim(), to: mismatch[2].trim() }
  }
  const missing = CODEX_MISSING_PROVIDER_RE.exec(message)
  const provider = (missing?.[1] ?? missing?.[2])?.trim()
  if (provider) {
    return { kind: 'missing', modelProvider: provider }
  }
  return null
}
