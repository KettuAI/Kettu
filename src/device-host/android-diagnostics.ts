// Failure classification and silent-failure guards for Android actions driven through agent-device.

import type { DeviceAction } from '@shared/device-agent'

export type AndroidActionFailureCode = 'uiautomation_conflict' | 'input_injection_failed'

export interface AndroidActionFailure {
  code: AndroidActionFailureCode
  message: string
}

export interface AndroidFailureDiagnostic {
  stdout?: string | null
  stderr?: string | null
  logTail?: string | null
}

export const ANDROID_UI_AUTOMATION_CONFLICT_GUIDANCE =
  'Another UiAutomation or accessibility test client is already registered on this Android device (only one UiAutomation connection is allowed per device). Close any lingering UI automation, accessibility test, or instrumentation processes on the device (or reboot the device if the registration stays held), then retry. Restarting the ADB server will not clear an active UiAutomation holder.'

export const ANDROID_INPUT_INJECTION_DENIED_GUIDANCE =
  'Android rejected input event injection. Enable USB debugging input/security permissions in Developer Options (for example "USB debugging (Security settings)" or "Disable permission monitoring" on OEM devices) and close any conflicting UI automation client, then retry.'

const UI_AUTOMATION_CONFLICT_EXCERPT_RE = /uiautomation(?:service)?\b[^"\r\n]*already registered!?/i

const UI_AUTOMATION_CONFLICT_RE =
  /uiautomation(?:service)?\b[^\r\n]*already registered|android_uiautomation_already_registered|uiautomation_already_registered/i

const INPUT_INJECTION_FAILURE_RE = new RegExp(
  [
    String.raw`inject_events`,
    String.raw`injecting (?:to another application|input events) requires`,
    String.raw`securityexception[^\r\n]*inject`,
    String.raw`exception occurred while executing ['"]?(?:tap|keyevent|text|swipe)['"]?`,
    String.raw`uiautomation input injection failed`,
    String.raw`injection was refused`,
    String.raw`injectinputevent[^\r\n]*(?:false|fail|refus|error|denied)`,
    String.raw`input event injection failed`,
    String.raw`\b(?:unable|failed|could not) to inject\b`,
    String.raw`android input (?:tap|keyevent|text|swipe) failed`,
  ].join('|'),
  'i',
)

const INPUT_ACTIONS = new Set<DeviceAction['type']>([
  'tap',
  'fill',
  'type',
  'scroll',
  'swipe',
  'button',
])

const DIAGNOSTIC_LOG_PATH_RE =
  /(?:^|[\s,(])(?:Diagnostics Log|Runner log|logPath|Log)\s*[:=]\s*["']?((?:\/|[A-Za-z]:[\\/])[^\r\n"']+)/im

function firstMatchingLine(text: string, pattern: RegExp): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line && pattern.test(line)) return line.slice(0, 300)
  }
  return null
}

/** True when Android reports that another UiAutomation client is already registered on the device. */
export function isAndroidUiAutomationConflict(text: string): boolean {
  return UI_AUTOMATION_CONFLICT_RE.test(text)
}

/** Extracts the concise UiAutomation already-registered cause text, if present. */
export function extractAndroidUiAutomationConflictLine(text: string): string | null {
  const excerpt = UI_AUTOMATION_CONFLICT_EXCERPT_RE.exec(text)?.[0]?.trim()
  if (excerpt) return excerpt.slice(0, 300)
  return firstMatchingLine(text, UI_AUTOMATION_CONFLICT_RE)
}

/** True when Android shell or automation helper output reports rejected/failed input injection. */
export function isAndroidInputInjectionFailure(text: string): boolean {
  return INPUT_INJECTION_FAILURE_RE.test(text)
}

/**
 * Extracts a diagnostic log path emitted by agent-device on POSIX or Windows hosts.
 * Callers must still restrict reads to allowed directories (temp dir / Kettu data dir).
 */
export function extractAndroidDiagnosticLogPath(text: string): string | undefined {
  const match = DIAGNOSTIC_LOG_PATH_RE.exec(text)
  return match?.[1]?.trim().replace(/[.,;)]+$/, '') || undefined
}

/**
 * Normalizes known Android automation failures (UiAutomation already-registered conflicts and
 * rejected input injection) into accurate, actionable messages without misleading ADB-restart advice.
 */
export function classifyAndroidFailure(
  diagnostic: AndroidFailureDiagnostic,
): AndroidActionFailure | null {
  const sources = [diagnostic.stderr, diagnostic.stdout, diagnostic.logTail].filter(
    (part): part is string => typeof part === 'string' && part.length > 0,
  )
  if (sources.length === 0) return null

  const combined = sources.join('\n')

  if (isAndroidUiAutomationConflict(combined)) {
    const detail = extractAndroidUiAutomationConflictLine(combined)
    const headline =
      detail && !/^android_uiautomation_already_registered$/i.test(detail)
        ? `Android UI automation conflict: ${detail}`
        : 'Android UI automation conflict: another UiAutomation client is already registered on this device.'
    return {
      code: 'uiautomation_conflict',
      message: `${headline}\nNext: ${ANDROID_UI_AUTOMATION_CONFLICT_GUIDANCE}`,
    }
  }

  if (isAndroidInputInjectionFailure(combined)) {
    const detail = firstMatchingLine(combined, INPUT_INJECTION_FAILURE_RE)
    const headline = detail
      ? `Android input injection failed: ${detail}`
      : 'Android input injection failed.'
    return {
      code: 'input_injection_failed',
      message: `${headline}\nNext: ${ANDROID_INPUT_INJECTION_DENIED_GUIDANCE}`,
    }
  }

  return null
}

/**
 * Strips accessibility-tree diff lines (`+ ...`, `- ...`, `= ...`) from `stdout` so app UI text
 * rendered inside a settled diff cannot trigger false positives, while keeping status, warning,
 * hint, and raw shell lines intact.
 */
function nonDiffStdoutLines(stdout: string): string {
  return stdout
    .split(/\r?\n/)
    .filter((line) => !/^\s*[+-=]\s/.test(line))
    .join('\n')
}

/**
 * Detects silent Android action failures when `agent-device` exits 0 despite an underlying
 * UiAutomation conflict (for example inside settle observation) or rejected shell input injection.
 */
export function detectSilentAndroidActionFailure(
  action: DeviceAction,
  stdout: string,
  stderr: string,
): AndroidActionFailure | null {
  if (!INPUT_ACTIONS.has(action.type)) return null
  return classifyAndroidFailure({
    stdout: nonDiffStdoutLines(stdout),
    stderr,
  })
}
