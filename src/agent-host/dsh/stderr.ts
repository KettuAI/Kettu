// Extracting concise, redacted diagnostics from DeepSeek Harness stderr, including structured
// startup failure reports and plugin/bundle skip and activation warnings.

import os from 'node:os'
import type { DshPluginWarning, DshPluginWarningKind } from '@shared/dsh-diagnostics'
import { redactLogText } from '@shared/log/process-log'
import { extractStderrSummary, stripAnsi } from '../exit-reason'

/** Bounded tail of stderr retained per dsh process or turn. */
export const STDERR_TAIL_LIMIT = 4 * 1024

/** Max characters kept for a structured `dsh: startup failed` failure detail. */
const MAX_STARTUP_DETAIL_CHARS = 480

/** Max characters kept for one plugin/bundle diagnostic warning. */
const MAX_PLUGIN_WARNING_CHARS = 320

/** Max deduplicated plugin warnings retained per snapshot. */
export const MAX_PLUGIN_WARNINGS = 20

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
const WAITING_PLUGINS_HEADER = /^Plugins waiting for services\b/i
const STARTUP_SECTION_END = /^(?:Plugins waiting for services\b|Full diagnostics:)/i
const FULL_DIAGNOSTICS_LINE = /^Full diagnostics:/i
const STACK_FRAME_LINE = /^\s*at\s+/
const PLUGIN_LABEL_LINE = /^([a-z0-9_.-]+)(?:\s+\(required\))?$/i
const PACKAGE_LINE = /^Package:\s+(.+)$/i

const SKIPPED_BUNDLE_LINE = /^dsh:\s+skipping profile bundle\s+"([^"]+)":\s*(.+)$/i
const INCOMPATIBLE_PLUGIN_LINE =
  /^(?:dsh:\s+warning:\s+)?Plugin\s+(@?[^@\s/]+(?:\/[^@\s]+)?)@[^\s]+\s+is incompatible with dsh\b.*$/i
const INACTIVE_HEADER_LINE = /^dsh:\s+warning:\s+\d+\s+entr(?:y|ies)\s+did not activate\b/i
const INACTIVE_ENTRY_LINE = /^([a-z0-9_./@-]+)\s+\(([^)]+)\):\s+(.+)$/i
const DSH_WARNING_LINE = /^dsh:\s+warning:\s+(.+)$/i
const AGENT_PRESET_WARN_LINE = /\bagent preset\s+([a-z0-9_.-]+):\s+(.+)$/i
const COMPATIBILITY_FILE_WARN_LINE = /^compatibility\.json\b.+$/i
const NON_PLUGIN_DSH_WARNING =
  /^(?:invalid DSH_TELEMETRY_MODE\b|allowing incompatible plugin versions\b|could not write startup diagnostics\b)/i
const PLUGIN_SIGNAL_RE =
  /\b(?:bundle|plugin|preset|compatibility|cordis\.patch|package|module|did not activate|incompatible)\b/i
const PACKAGE_IN_TEXT_RE =
  /(?:"(@?[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?)"|(@[a-z0-9_.-]+\/[a-z0-9_.-]+))/i
const USER_HOME_POSIX_RE = /\/(?:Users|home)\/[^/\s"'`]+/g
const USER_HOME_WIN_RE = /[A-Za-z]:\\Users\\[^\\\s"'`]+/g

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

function sanitizeHomePaths(text: string, homeDir?: string): string {
  let out = text
  const roots = new Set<string>()
  const addRoot = (value: string | undefined): void => {
    const trimmed = value?.trim().replace(/[\\/]+$/, '')
    if (trimmed && trimmed.length > 1) roots.add(trimmed)
  }
  addRoot(homeDir)
  addRoot(os.homedir())
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    out = out.split(root).join('~')
    const posix = root.replace(/\\/g, '/')
    if (posix !== root) out = out.split(posix).join('~')
  }
  out = out.replace(USER_HOME_POSIX_RE, '~').replace(USER_HOME_WIN_RE, '~')
  return out
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

/** Sanitizes secrets, ANSI escapes, and user home paths from a DSH plugin diagnostic message. */
export function redactDshPluginDiagnostic(text: string, homeDir?: string): string {
  const plain = stripAnsi(text)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
  const redacted = sanitizeHomePaths(redactDshLine(plain), homeDir).replace(/\s+/g, ' ').trim()
  return truncate(redacted, MAX_PLUGIN_WARNING_CHARS)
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

/**
 * Parses plugin/bundle skip reports, compatibility warnings, inactive optional entries, preset
 * activation errors, and startup failures from DeepSeek Harness stderr. Every message is redacted
 * for secrets and user home paths.
 */
export function extractDshPluginWarnings(
  stderr: string,
  source: 'runtime' | 'config',
  homeDir?: string,
): DshPluginWarning[] {
  if (!stderr.trim()) return []
  const rawLines = stripAnsi(stderr)
    .split('\n')
    .map((line) => line.replace(/\r$/, '').split('\r').pop() ?? '')
  const out: DshPluginWarning[] = []
  const seen = new Set<string>()
  const push = (kind: DshPluginWarningKind, plugin: string | null, rawMessage: string): void => {
    if (out.length >= MAX_PLUGIN_WARNINGS) return
    const message = redactDshPluginDiagnostic(rawMessage, homeDir)
    if (!message) return
    const normalizedPlugin = plugin?.trim() || null
    const key = `${kind}|${normalizedPlugin ?? ''}|${message}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ plugin: normalizedPlugin, kind, message, source })
  }

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim()
    if (!trimmed || DSH_INFO_STDERR_LINE.test(trimmed)) continue

    // 1. `dsh: skipping profile bundle "<pkg>": <reason>` (reportSkippedBundles)
    const skipped = SKIPPED_BUNDLE_LINE.exec(trimmed)
    if (skipped) {
      const pkg = skipped[1]!
      const reason = skipped[2]!.replace(/^Error:\s*/i, '').trim()
      const kind: DshPluginWarningKind = /\bis incompatible with dsh\b/i.test(reason)
        ? 'incompatible'
        : 'skipped'
      push(kind, pkg, reason)
      continue
    }

    // 2. `dsh: warning: <N> entry|entries did not activate` (activationDiagnostic)
    if (INACTIVE_HEADER_LINE.test(trimmed)) {
      let matchedAny = false
      for (let j = i + 1; j < rawLines.length; j++) {
        const next = rawLines[j]!.trim()
        if (!next) break
        if (STACK_FRAME_LINE.test(next)) continue
        if (/^dsh:/i.test(next)) {
          i = j - 1
          break
        }
        const entry = INACTIVE_ENTRY_LINE.exec(next)
        if (entry) {
          matchedAny = true
          const [, id, pkgName, detail] = entry
          push('failed', pkgName!, `${id}: ${detail}`)
          i = j
          continue
        }
        i = j - 1
        break
      }
      if (!matchedAny) push('failed', null, trimmed.replace(/^dsh:\s+warning:\s+/i, ''))
      continue
    }

    // 3. `dsh: startup failed: ...` (startupDiagnostic)
    if (STARTUP_FAILED_LINE.test(trimmed)) {
      let section: 'none' | 'failed' | 'waiting' = 'none'
      let currentId: string | null = null
      let currentPkg: string | null = null
      let currentErrors: string[] = []
      let foundDetail = false
      const flushFailed = (): void => {
        if (!currentId && !currentPkg) return
        if (currentErrors.length > 0) {
          foundDetail = true
          push('failed', currentPkg ?? currentId, currentErrors.join(' '))
        }
        currentId = null
        currentPkg = null
        currentErrors = []
      }
      for (let j = i + 1; j < rawLines.length; j++) {
        const line = rawLines[j]!
        const tLine = line.trim()
        if (FULL_DIAGNOSTICS_LINE.test(tLine)) {
          flushFailed()
          i = j
          break
        }
        if (FAILED_PLUGINS_HEADER.test(tLine)) {
          flushFailed()
          section = 'failed'
          i = j
          continue
        }
        if (WAITING_PLUGINS_HEADER.test(tLine)) {
          flushFailed()
          section = 'waiting'
          i = j
          continue
        }
        if (!tLine) {
          if (section === 'failed') flushFailed()
          i = j
          continue
        }
        if (section === 'failed') {
          if (STACK_FRAME_LINE.test(tLine)) {
            i = j
            continue
          }
          const pkgMatch = PACKAGE_LINE.exec(tLine)
          if (pkgMatch) {
            currentPkg = pkgMatch[1]!.trim()
            i = j
            continue
          }
          const labelMatch = PLUGIN_LABEL_LINE.exec(tLine)
          if (labelMatch && /^\s{0,2}\S/.test(line)) {
            flushFailed()
            currentId = labelMatch[1]!
            i = j
            continue
          }
          if (currentErrors.length < 2) currentErrors.push(tLine)
          i = j
          continue
        }
        if (section === 'waiting') {
          if (/^Plugin\s+Missing services$/i.test(tLine)) {
            i = j
            continue
          }
          const waitMatch = /^([a-z0-9_.-]+)(?:\s+\(required\))?\s{2,}(.+)$/i.exec(tLine)
          if (waitMatch) {
            foundDetail = true
            push('failed', waitMatch[1]!, `waiting for services: ${waitMatch[2]!.trim()}`)
            i = j
            continue
          }
        }
      }
      flushFailed()
      if (!foundDetail) push('failed', null, trimmed.replace(/^dsh:\s+/i, ''))
      continue
    }

    // 4. Explicit plugin incompatibility line
    const incompatible = INCOMPATIBLE_PLUGIN_LINE.exec(trimmed)
    if (incompatible) {
      push('incompatible', incompatible[1]!, trimmed.replace(/^dsh:\s+warning:\s+/i, ''))
      continue
    }

    // 5. `dsh: warning: ...` (reportBundlePluginWarnings, profile compatibility warnings)
    const warning = DSH_WARNING_LINE.exec(trimmed)
    if (warning) {
      const body = warning[1]!.trim()
      if (NON_PLUGIN_DSH_WARNING.test(body)) continue
      if (PLUGIN_SIGNAL_RE.test(body)) {
        const pkgMatch = PACKAGE_IN_TEXT_RE.exec(body)
        const pkg = pkgMatch?.[1] ?? pkgMatch?.[2] ?? null
        push('warning', pkg, body)
      }
      continue
    }

    // 6. Standalone compatibility.json warning written directly to stderr by compatibility-preflight
    if (COMPATIBILITY_FILE_WARN_LINE.test(trimmed)) {
      push('warning', null, trimmed)
      continue
    }

    // 7. Cordis logger warning for broken agent preset activation
    const presetWarn = AGENT_PRESET_WARN_LINE.exec(trimmed)
    if (presetWarn) {
      push('failed', `preset:${presetWarn[1]!}`, presetWarn[2]!)
    }
  }

  return out
}
