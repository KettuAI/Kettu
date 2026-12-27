// Extracting concise, redacted diagnostics from DeepSeek Harness stderr, including structured
// startup failure reports emitted when a required plugin (such as `credentials`) fails to activate.

import { redactLogText } from '@shared/log/process-log'
import { extractStderrSummary, stripAnsi } from '../exit-reason'

/** Bounded tail of stderr retained per dsh process or turn. */
export const STDERR_TAIL_LIMIT = 4 * 1024

/** Max characters kept for a structured `dsh: startup failed` failure detail. */
const MAX_STARTUP_DETAIL_CHARS = 480

// Cordis info/debug/success log lines on stderr never explain why a process or turn failed.
const DSH_INFO_STDERR_LINE =
  /^(?:\[?(?:\d{4}-\d{2}-\d{2}[T\s])?\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?\s*)?\[[IDS]\]\s/

// Explicit error/auth/HTTP signals used to prioritize stderr lines and gate pre-turn startup stderr.
const DSH_STDERR_ERROR =
  /\[[EW]\]|\b(?:[A-Za-z_][A-Za-z0-9_]*Error(?=:)|error|err|fatal|panic|exception|unhandled|failed|unauthorized|forbidden|invalid|expired|quota|balance|rate[\s_-]?limit|timeout|timed out|refused|denied|econnrefused|econnreset|enotfound|etimedout|401|402|403|404|429|5\d\d)\b/i

// `@deepseek-ai/dsh-credentials-local` prefixes diagnostics with `credentials-local: <path|msg>`,
// throws `CredentialsDocumentError: <msg>`, and formats parse errors as `.../.credentials.yaml: <err>`.
// Strip the logger label and redact around those fixed labels so `redactLogText` does not treat
// them as `credential*:` key/value secret assignments while still redacting secrets and home paths.
const CREDENTIALS_LOCAL_PREFIX = /\bcredentials-local:\s+/gi
const ERROR_CLASS_PREFIX = /^([A-Za-z_][A-Za-z0-9_]*Error:\s+)([\s\S]*)$/
const CREDENTIALS_FILE_COLON = /(\.credentials\.ya?ml)(:\s+)/i

const STARTUP_FAILED_LINE = /^dsh:\s+startup failed\b/i
const FAILED_PLUGINS_HEADER = /^Failed plugins\b/i
const STARTUP_SECTION_END = /^(?:Plugins waiting for services\b|Full diagnostics:)/i
const STACK_FRAME_LINE = /^\s*at\s+/
const PLUGIN_LABEL_LINE = /^[a-z0-9_.-]+(?:\s+\(required\))?$/i
const PACKAGE_LINE = /^Package:\s+/i

function redactDshBody(body: string): string {
  const fileMatch = CREDENTIALS_FILE_COLON.exec(body)
  if (!fileMatch) return redactLogText(body)
  const splitAt = fileMatch.index + fileMatch[1]!.length
  const separator = fileMatch[2]!
  return `${redactLogText(body.slice(0, splitAt))}${separator}${redactLogText(body.slice(splitAt + separator.length))}`
}

function redactDshLine(line: string): string {
  const withoutLogger = line.replace(CREDENTIALS_LOCAL_PREFIX, '')
  const match = ERROR_CLASS_PREFIX.exec(withoutLogger)
  if (!match) return redactDshBody(withoutLogger)
  return `${match[1]}${redactDshBody(match[2]!)}`
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

/**
 * Extracts the first failed plugin's error message (and any recovery guidance line before its stack
 * trace) from a `dsh: startup failed:` report, keeping paths and `chmod 600` commands intact.
 */
function extractStartupFailure(rawLines: readonly string[]): string | null {
  const headlineIndex = rawLines.findIndex((line) => STARTUP_FAILED_LINE.test(line.trim()))
  if (headlineIndex < 0) return null

  const failedHeaderIndex = rawLines.findIndex(
    (line, index) => index > headlineIndex && FAILED_PLUGINS_HEADER.test(line.trim()),
  )
  const details: string[] = []
  if (failedHeaderIndex >= 0) {
    for (let i = failedHeaderIndex + 1; i < rawLines.length; i++) {
      const trimmed = rawLines[i]!.trim()
      if (!trimmed) {
        if (details.length > 0) break
        continue
      }
      if (STARTUP_SECTION_END.test(trimmed)) break
      if (STACK_FRAME_LINE.test(trimmed)) {
        if (details.length > 0) break
        continue
      }
      if (PACKAGE_LINE.test(trimmed) || PLUGIN_LABEL_LINE.test(trimmed)) {
        if (details.length > 0) break
        continue
      }
      details.push(redactDshLine(trimmed).trim())
      if (details.length >= 2) break
    }
  }
  const summary = details.filter(Boolean).join('\n')
  if (summary) return truncate(summary, MAX_STARTUP_DETAIL_CHARS)
  const headline = redactDshLine(rawLines[headlineIndex]!.trim()).trim()
  return headline ? truncate(headline, MAX_STARTUP_DETAIL_CHARS) : null
}

/** Extracts a concise, redacted diagnostic from dsh stderr, filtering Cordis info/debug noise. */
export function extractDshStderrDetail(stderr: string, requireErrorSignal: boolean): string | null {
  if (!stderr.trim()) return null
  const lines = stripAnsi(stderr)
    .split('\n')
    .map((line) => line.replace(/\r$/, '').split('\r').pop() ?? '')
    .filter((line) => {
      const trimmed = line.trim()
      return trimmed !== '' && !DSH_INFO_STDERR_LINE.test(trimmed)
    })
  if (lines.length === 0) return null
  const startup = extractStartupFailure(lines)
  if (startup) return startup
  const errorLines = lines.filter((line) => DSH_STDERR_ERROR.test(line))
  const candidate = errorLines.length > 0 ? errorLines : requireErrorSignal ? [] : lines
  if (candidate.length === 0) return null
  const summary = extractStderrSummary(candidate.join('\n'), { redact: redactDshLine })
  return summary?.summary || null
}
