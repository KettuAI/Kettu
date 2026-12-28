// DeepSeek Harness 0.4+ agent preset discovery (`--profile sdk-preset`) and static config-dump
// parsing. Older DSH releases (< 0.4.0-rc.1) keep `--profile sdk` without agent presets.

import { spawn, type ChildProcess } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { parseDocument, type ScalarTag } from 'yaml'
import { compareVersions, normalizeVersion } from '../versions'

/** Legacy SDK profile kept for DSH releases prior to `0.4.0-rc.1`. */
export const DSH_SDK_PROFILE = 'sdk'
/** Preset-enabled SDK profile introduced in `@deepseek-ai/dsh@0.4.0-rc.1`. */
export const DSH_SDK_PRESET_PROFILE = 'sdk-preset'
/** First `@deepseek-ai/dsh` release that ships `--profile sdk-preset` and agent presets. */
export const DSH_PRESET_MIN_VERSION = '0.4.0-rc.1'

export type DshSdkProfile = typeof DSH_SDK_PROFILE | typeof DSH_SDK_PRESET_PROFILE

/** The five built-in presets shipped by `@deepseek-ai/dsh-sdk-preset`, in roster order. */
export const BUILT_IN_PRESET_IDS = ['standard', 'chat', 'ptc', 'minimal', 'cordis'] as const

export type BuiltInDshPresetId = (typeof BUILT_IN_PRESET_IDS)[number]

const BUILT_IN_SET: ReadonlySet<string> = new Set(BUILT_IN_PRESET_IDS)

/** Fallback roster when `--dump-config` has not succeeded yet on a 0.4+ runtime. */
export const BUILT_IN_DSH_PRESETS: readonly DshAgentPreset[] = [
  { id: 'standard', order: 1, builtIn: true },
  { id: 'chat', order: 2, builtIn: true },
  { id: 'ptc', order: 3, builtIn: true },
  { id: 'minimal', order: 4, builtIn: true },
  { id: 'cordis', order: 5, builtIn: true },
]

const AGENT_PRESET_PLUGIN = '@deepseek-ai/dsh-agent-preset'
const AGENT_PRESET_REGISTRY_PLUGIN = '@deepseek-ai/dsh-agent-preset-registry'
const AGENT_PRESET_REGISTRY_ID = 'agent-preset-registry'
const PATCH_FILE = 'cordis.patch.yml'
const DUMP_TIMEOUT_MS = 15_000
const MAX_DUMP_STDOUT_BYTES = 2 * 1024 * 1024
const MAX_DUMP_STDERR_BYTES = 32 * 1024

// Passive YAML tag for DSH's `!!js` expressions so `--dump-config` output parses statically
// without evaluating any JavaScript.
const DSH_JS_TAG: ScalarTag = {
  tag: 'tag:yaml.org,2002:js',
  identify: () => false,
  resolve: (value: string) => ({ __dshJs: value }),
}

const CORE_BUNDLE_NAMES: ReadonlySet<string> = new Set([
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-sdk-app',
  '@deepseek-ai/dsh-sdk-preset',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-desktop-host',
  '@deepseek-ai/dsh-headless',
  '@deepseek-ai/dsh-acp-app',
  '@deepseek-ai/dsh-sdk-minimal',
  '@deepseek-ai/dsh-cua-mcp',
])

export interface DshAgentPreset {
  id: string
  /** Declared name from YAML; omitted for built-in presets whose copy is localized. */
  name?: string
  /** Declared description from YAML; omitted for built-in presets. */
  description?: string
  order?: number
  /** True for the five shipped presets when they do not override their own `name`. */
  builtIn: boolean
}

export interface DshConfigDumpRow {
  id: string | null
  name: string
  disabled: boolean
}

export interface ParsedDshConfigDump {
  registryEnabled: boolean
  defaultPreset: string | null
  presets: DshAgentPreset[]
  rows: DshConfigDumpRow[]
}

/** Whether a DSH runtime version is known to ship `--profile sdk-preset` and agent presets. */
export function supportsDshPresets(version: string | null | undefined): boolean {
  if (!version) return false
  const normalized = normalizeVersion(version)
  if (!normalized) return false
  return compareVersions(normalized, DSH_PRESET_MIN_VERSION) >= 0
}

/** The SDK profile Kettu should run for a detected DSH version. */
export function dshProfileForVersion(version: string | null | undefined): DshSdkProfile {
  return supportsDshPresets(version) ? DSH_SDK_PRESET_PROFILE : DSH_SDK_PROFILE
}

export function isBuiltInPresetId(id: string): id is BuiltInDshPresetId {
  return BUILT_IN_SET.has(id)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function sortPresets(presets: readonly DshAgentPreset[]): DshAgentPreset[] {
  return [...presets].sort((a, b) => {
    if (a.builtIn !== b.builtIn) return a.builtIn ? -1 : 1
    const orderDiff = (a.order ?? Number.POSITIVE_INFINITY) - (b.order ?? Number.POSITIVE_INFINITY)
    return orderDiff !== 0 ? orderDiff : a.id.localeCompare(b.id)
  })
}

/**
 * Parses the static YAML output of `dsh --profile <profile> --dump-config` without evaluating any
 * `!!js` expressions. Extracts the preset registry default, every enabled `@deepseek-ai/dsh-agent-preset`
 * row (distinguishing built-in vs custom as DSH's own display rules do), and top-level plugin rows.
 */
export function parseDshConfigDump(yamlText: string): ParsedDshConfigDump {
  if (!yamlText.trim()) {
    return { registryEnabled: false, defaultPreset: null, presets: [], rows: [] }
  }
  const doc = parseDocument(yamlText, { customTags: [DSH_JS_TAG] })
  if (doc.errors.length > 0) {
    return { registryEnabled: false, defaultPreset: null, presets: [], rows: [] }
  }
  let plain: unknown
  try {
    plain = doc.toJS()
  } catch {
    return { registryEnabled: false, defaultPreset: null, presets: [], rows: [] }
  }
  if (!Array.isArray(plain)) {
    return { registryEnabled: false, defaultPreset: null, presets: [], rows: [] }
  }

  let registryEnabled = false
  let defaultPreset: string | null = null
  const byId = new Map<string, DshAgentPreset>()
  const rows: DshConfigDumpRow[] = []

  for (const item of plain) {
    const entry = asRecord(item)
    if (!entry) continue
    const rowId = nonEmptyString(entry.id) ?? null
    const name = nonEmptyString(entry.name)
    const disabled = entry.disabled === true
    if (name) rows.push({ id: rowId, name, disabled })

    const config = asRecord(entry.config)
    if (name === AGENT_PRESET_REGISTRY_PLUGIN || rowId === AGENT_PRESET_REGISTRY_ID) {
      registryEnabled = !disabled
      const def = nonEmptyString(config?.default)
      if (def) defaultPreset = def
      continue
    }
    if (name === AGENT_PRESET_PLUGIN && !disabled && config) {
      const id = nonEmptyString(config.id)
      if (!id) continue
      const declaredName = nonEmptyString(config.name)
      const declaredDescription = nonEmptyString(config.description)
      const order =
        typeof config.order === 'number' && Number.isFinite(config.order) ? config.order : undefined
      // Mirrors `@deepseek-ai/dsh-agent-preset-registry/display`: a shipped preset publishes no
      // `name`; a declaration that names itself owns its copy as a custom preset.
      const builtIn = declaredName === undefined && isBuiltInPresetId(id)
      byId.set(id, {
        id,
        ...(declaredName !== undefined ? { name: declaredName } : {}),
        ...(declaredDescription !== undefined ? { description: declaredDescription } : {}),
        ...(order !== undefined ? { order } : {}),
        builtIn,
      })
    }
  }

  return {
    registryEnabled,
    defaultPreset,
    presets: sortPresets([...byId.values()]),
    rows,
  }
}

async function fileStamp(target: string): Promise<string> {
  try {
    const info = await stat(target)
    return `${Math.trunc(info.mtimeMs)}:${info.size}`
  } catch {
    return '0'
  }
}

async function profileCustomBundles(profileDir: string): Promise<string[]> {
  try {
    const raw = await readFile(path.join(profileDir, 'package.json'), 'utf8')
    const parsed = JSON.parse(raw) as {
      dependencies?: Record<string, unknown>
      dsh?: { profile?: { bundles?: unknown } }
    }
    const names = new Set<string>()
    const bundles = parsed.dsh?.profile?.bundles
    if (Array.isArray(bundles)) {
      for (const item of bundles) {
        if (typeof item === 'string' && item && !CORE_BUNDLE_NAMES.has(item)) names.add(item)
      }
    }
    if (parsed.dependencies && typeof parsed.dependencies === 'object') {
      for (const dep of Object.keys(parsed.dependencies)) {
        if (dep && !CORE_BUNDLE_NAMES.has(dep)) names.add(dep)
      }
    }
    return [...names].sort()
  } catch {
    return []
  }
}

/**
 * Lightweight change stamp for files that can alter a profile's available presets or plugins,
 * allowing Kettu to refresh the preset roster without restarting.
 */
export async function presetsStamp(home: string, profile: string): Promise<string> {
  const profileDir = path.join(home, 'profiles', profile)
  const bundles = await profileCustomBundles(profileDir)
  const targets = [
    path.join(home, PATCH_FILE),
    path.join(profileDir, 'package.json'),
    path.join(profileDir, PATCH_FILE),
    path.join(profileDir, 'node_modules'),
    ...bundles.flatMap((bundle) => [
      path.join(profileDir, 'node_modules', bundle, 'package.json'),
      path.join(profileDir, 'node_modules', bundle, PATCH_FILE),
    ]),
  ]
  const stamps = await Promise.all(targets.map(fileStamp))
  return `${profile}|${bundles.join(',')}|${stamps.join('|')}`
}

export interface DumpConfigRun {
  spawn(stop: AbortSignal): ChildProcess
  signal?: AbortSignal
  timeoutMs?: number
}

export interface DumpConfigResult {
  dump: ParsedDshConfigDump | null
  stderr: string
  exitCode: number | null
  error: string | null
}

/**
 * Runs `dsh --profile <profile> --dump-config` as a short-lived static command (never booting a
 * runtime or touching session persistence) and parses its YAML output.
 */
export async function runDshDumpConfig(run: DumpConfigRun): Promise<DumpConfigResult> {
  const stop = new AbortController()
  const onParentAbort = (): void => stop.abort()
  if (run.signal?.aborted) stop.abort()
  else run.signal?.addEventListener('abort', onParentAbort, { once: true })

  let child: ChildProcess
  try {
    child = run.spawn(stop.signal)
  } catch (error) {
    run.signal?.removeEventListener('abort', onParentAbort)
    return {
      dump: null,
      stderr: '',
      exitCode: null,
      error: (error as Error)?.message ?? String(error),
    }
  }

  let stdout = ''
  let stdoutTruncated = false
  let stderr = ''
  let spawnError: string | null = null
  let timedOut = false

  child.stdout?.on('data', (chunk: Buffer | string) => {
    if (stdoutTruncated) return
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (stdout.length + text.length > MAX_DUMP_STDOUT_BYTES) {
      stdoutTruncated = true
      return
    }
    stdout += text
  })
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (text) stderr = `${stderr}${text}`.slice(-MAX_DUMP_STDERR_BYTES)
  })

  const timeoutMs = run.timeoutMs ?? DUMP_TIMEOUT_MS
  const exitCode = await new Promise<number | null>((resolve) => {
    let settled = false
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(code)
    }
    const timer = setTimeout(() => {
      timedOut = true
      stop.abort()
      try {
        child.kill('SIGKILL')
      } catch {
        // Process already exited.
      }
      finish(null)
    }, timeoutMs)
    timer.unref()
    child.once('error', (error: Error) => {
      spawnError = error.message
      finish(null)
    })
    child.once('close', (code) => finish(code))
    try {
      child.stdin?.end()
    } catch {
      // Stdin may not be piped.
    }
  })

  run.signal?.removeEventListener('abort', onParentAbort)

  if (spawnError) {
    return { dump: null, stderr, exitCode, error: spawnError }
  }
  if (timedOut) {
    return {
      dump: null,
      stderr,
      exitCode,
      error: `dsh --dump-config timed out after ${timeoutMs}ms`,
    }
  }
  if (run.signal?.aborted) {
    return { dump: null, stderr, exitCode, error: null }
  }
  if (exitCode !== 0 || stdoutTruncated || !stdout.trim()) {
    return {
      dump: null,
      stderr,
      exitCode,
      error: stdoutTruncated
        ? 'dsh --dump-config output exceeded size limit'
        : exitCode !== 0
          ? `dsh --dump-config exited with code ${exitCode}`
          : 'dsh --dump-config produced empty output',
    }
  }
  return {
    dump: parseDshConfigDump(stdout),
    stderr,
    exitCode,
    error: null,
  }
}

/**
 * Convenience runner for static `dsh --profile <profile> --dump-config` directly from a resolved
 * command spec and environment (used by read-only Settings diagnostics).
 */
export function spawnDshDumpConfig(
  spec: { command: string; args: readonly string[]; env?: Readonly<Record<string, string>> },
  env: Readonly<Record<string, string | undefined>>,
  profile: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<DumpConfigResult> {
  return runDshDumpConfig({
    signal: options?.signal,
    timeoutMs: options?.timeoutMs,
    spawn: (stop) =>
      spawn(spec.command, [...spec.args, '--profile', profile, '--dump-config'], {
        env: { ...env, ...spec.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        signal: stop,
      }),
  })
}

const PRESETS_MAX_AGE_MS = 600_000
const PRESETS_RETRY_MS = 60_000
const PRESETS_WAIT_MS = 10_000

const PRESETS_CACHE = new Map<
  string,
  { presets: DshAgentPreset[]; defaultPreset: string | null; stamp: string; due: number }
>()

export interface DshPresetRosterContext {
  spawnDump(profile: DshSdkProfile, folder: string, stop: AbortSignal): ChildProcess
  signal: AbortSignal
  isDone(): boolean
  onStderr(folder: string, stderr: string): void
  onChange(): void
}

/**
 * Manages cached and mtime-refreshed DSH 0.4+ agent preset discovery for a `DshConnection`.
 */
export class DshPresetRoster {
  private presets: DshAgentPreset[] = []
  private defaultPreset: string | null = null
  private stampKey: string | null = null
  private due = 0
  private reading: Promise<void> | null = null

  constructor(private readonly ctx: DshPresetRosterContext) {}

  current(profile: DshSdkProfile): readonly DshAgentPreset[] | undefined {
    if (profile !== DSH_SDK_PRESET_PROFILE) return undefined
    return this.presets.length > 0 ? this.presets : BUILT_IN_DSH_PRESETS
  }

  defaultId(profile: DshSdkProfile): string | null {
    if (profile !== DSH_SDK_PRESET_PROFILE) return null
    const list = this.presets.length > 0 ? this.presets : BUILT_IN_DSH_PRESETS
    if (this.defaultPreset && list.some((preset) => preset.id === this.defaultPreset)) {
      return this.defaultPreset
    }
    return list[0]?.id ?? 'standard'
  }

  has(profile: DshSdkProfile, id: string): boolean {
    return this.current(profile)?.some((preset) => preset.id === id) ?? false
  }

  async refresh(profile: DshSdkProfile, folder: string, force: boolean): Promise<void> {
    if (profile !== DSH_SDK_PRESET_PROFILE || this.ctx.isDone()) return
    const stamp = await presetsStamp(folder, profile)
    const kept = PRESETS_CACHE.get(folder)
    if (this.presets.length === 0 && kept) {
      this.presets = kept.presets
      this.defaultPreset = kept.defaultPreset
      this.stampKey = kept.stamp
      this.due = kept.due
    }
    if (!this.reading && (force || stamp !== this.stampKey || Date.now() >= this.due)) {
      this.stampKey = stamp
      this.reading = this.read(profile, folder, stamp)
        .catch(() => {
          this.due = Date.now() + PRESETS_RETRY_MS
        })
        .finally(() => {
          this.reading = null
        })
    }
  }

  private async read(profile: DshSdkProfile, folder: string, stamp: string): Promise<void> {
    const result = await runDshDumpConfig({
      signal: this.ctx.signal,
      spawn: (stop) => this.ctx.spawnDump(profile, folder, stop),
    })
    if (this.ctx.isDone()) return
    if (result.stderr) this.ctx.onStderr(folder, result.stderr)
    const before = JSON.stringify([this.presets, this.defaultPreset])
    if (result.dump && result.dump.presets.length > 0) {
      this.presets = result.dump.presets
      this.defaultPreset = result.dump.defaultPreset ?? result.dump.presets[0]!.id
      this.due = Date.now() + PRESETS_MAX_AGE_MS
      PRESETS_CACHE.set(folder, {
        presets: this.presets,
        defaultPreset: this.defaultPreset,
        stamp,
        due: this.due,
      })
    } else {
      if (this.presets.length === 0) {
        this.presets = [...BUILT_IN_DSH_PRESETS]
        this.defaultPreset = 'standard'
      }
      this.due = Date.now() + PRESETS_RETRY_MS
    }
    if (JSON.stringify([this.presets, this.defaultPreset]) !== before) this.ctx.onChange()
  }

  async waitSoon(signal?: AbortSignal): Promise<void> {
    if (!this.reading || signal?.aborted) return
    let timer: ReturnType<typeof setTimeout> | null = null
    let onAbort: (() => void) | null = null
    await Promise.race([
      this.reading,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PRESETS_WAIT_MS)
        timer.unref()
        if (signal) {
          onAbort = resolve
          signal.addEventListener('abort', onAbort, { once: true })
        }
      }),
    ])
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}
