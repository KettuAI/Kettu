// Read-only DeepSeek Harness profile, plugin, and load diagnostic scanner for Settings > Harnesses.
// Inspects the active Kettu profile (`sdk-preset` on DSH 0.4+, `sdk` on older releases) and scans
// sibling profiles (such as `desktop` and `web`) purely from disk without modifying any profile
// files or launching restricted profiles.

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { parseDocument, type ScalarTag } from 'yaml'
import type {
  DshHarnessDiagnostics,
  DshOtherProfilePlugin,
  DshPluginStatus,
  DshPluginWarning,
  DshPluginWarningKind,
  DshProfilePlugin,
} from '@shared/dsh-diagnostics'
import {
  DSH_SDK_PRESET_PROFILE,
  dshProfileForVersion,
  spawnDshDumpConfig,
  type DshConfigDumpRow,
  type DshSdkProfile,
  type DumpConfigResult,
} from './presets'
import { dshHome } from './credentials'
import type { Detection } from '../catalog'
import { extractDshPluginWarnings, MAX_PLUGIN_WARNINGS, redactDshPluginDiagnostic } from './stderr'

const PATCH_FILE = 'cordis.patch.yml'
const COMPATIBILITY_FILE = 'compatibility.json'

/** Shipped core profile template bundles that are part of DSH itself rather than user plugins. */
const CORE_PROFILE_BUNDLES: ReadonlySet<string> = new Set([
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

const BUILTIN_PLUGIN_PREFIXES = ['@deepseek-ai/dsh-', '@deepseek-ai/cordis-', 'cordis:'] as const

/** Passive YAML tag so user `cordis.patch.yml` `!!js` values parse statically without execution. */
const DSH_JS_TAG: ScalarTag = {
  tag: 'tag:yaml.org,2002:js',
  identify: () => false,
  resolve: (value: string) => ({ __dshJs: value }),
}

const WARNING_RANK: Readonly<Record<DshPluginWarningKind, number>> = {
  failed: 0,
  incompatible: 1,
  skipped: 2,
  warning: 3,
}

const PREFERRED_PROFILE_ORDER = ['desktop', 'web', 'sdk', 'sdk-preset', 'acp', 'headless']

/** Bounded runtime stderr diagnostics keyed by canonical DSH home path. */
const RUNTIME_WARNINGS = new Map<string, DshPluginWarning[]>()
const MAX_TRACKED_HOMES = 16

function homeKey(home: string): string {
  return path.resolve(home)
}

/** Records redacted plugin/bundle warnings parsed from a live `dsh` process stderr stream. */
export function recordDshRuntimeStderr(
  home: string,
  stderr: string,
  options?: { replace?: boolean },
): void {
  const parsed = extractDshPluginWarnings(stderr, 'runtime', home)
  const key = homeKey(home)
  if (parsed.length === 0) {
    if (options?.replace) RUNTIME_WARNINGS.delete(key)
    return
  }
  const base = options?.replace ? [] : (RUNTIME_WARNINGS.get(key) ?? [])
  const merged = mergeWarnings(base, parsed)
  if (RUNTIME_WARNINGS.size >= MAX_TRACKED_HOMES && !RUNTIME_WARNINGS.has(key)) {
    const oldest = RUNTIME_WARNINGS.keys().next().value
    if (oldest !== undefined) RUNTIME_WARNINGS.delete(oldest)
  }
  RUNTIME_WARNINGS.set(key, merged)
}

/** Clears cached runtime plugin warnings for `home` (e.g. after a clean session startup). */
export function clearDshRuntimeWarnings(home: string): void {
  RUNTIME_WARNINGS.delete(homeKey(home))
}

/** Returns currently recorded runtime stderr plugin warnings for `home`. */
export function getDshRuntimeWarnings(home: string): DshPluginWarning[] {
  return [...(RUNTIME_WARNINGS.get(homeKey(home)) ?? [])]
}

function mergeWarnings(...groups: readonly (readonly DshPluginWarning[])[]): DshPluginWarning[] {
  const seen = new Set<string>()
  const merged: DshPluginWarning[] = []
  for (const group of groups) {
    for (const item of group) {
      const key = `${item.kind}|${item.plugin ?? ''}|${item.message}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(item)
    }
  }
  merged.sort(
    (a, b) =>
      WARNING_RANK[a.kind] - WARNING_RANK[b.kind] ||
      (a.plugin ?? '').localeCompare(b.plugin ?? '') ||
      a.message.localeCompare(b.message),
  )
  return merged.slice(0, MAX_PLUGIN_WARNINGS)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isBuiltInPluginName(name: string): boolean {
  return BUILTIN_PLUGIN_PREFIXES.some((prefix) => name.startsWith(prefix))
}

function packageBaseName(pluginName: string): string {
  if (pluginName.startsWith('@')) {
    const parts = pluginName.split('/')
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : pluginName
  }
  return pluginName.split('/')[0] ?? pluginName
}

interface PackageManifestInfo {
  version: string | null
  title: string | null
  description: string | null
  isBundle: boolean
  patchPaths: string[]
  hasClientUi: boolean
}

async function readJsonFile(
  file: string,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string; missing: boolean }> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return {
      ok: false,
      error: (error as Error).message,
      missing: code === 'ENOENT' || code === 'ENOTDIR',
    }
  }
  try {
    return { ok: true, data: JSON.parse(text) as unknown }
  } catch (error) {
    return { ok: false, error: (error as Error).message, missing: false }
  }
}

async function readLocalizedMeta(
  packageDir: string,
  locale: string,
): Promise<{ title: string | null; description: string | null }> {
  const candidates = locale.toLowerCase().startsWith('zh')
    ? ['zh.json', 'en.json']
    : ['en.json', 'zh.json']
  for (const name of candidates) {
    const parsed = await readJsonFile(path.join(packageDir, 'locale', name))
    if (!parsed.ok) continue
    const meta = asRecord(asRecord(parsed.data)?.meta)
    const title = nonEmptyString(meta?.title)
    const description = nonEmptyString(meta?.description)
    if (title || description) return { title, description }
  }
  return { title: null, description: null }
}

async function readInstalledPackageInfo(
  profileDir: string,
  pkgName: string,
  locale: string,
): Promise<PackageManifestInfo | null> {
  const pkgDir = path.join(profileDir, 'node_modules', ...pkgName.split('/'))
  const parsed = await readJsonFile(path.join(pkgDir, 'package.json'))
  if (!parsed.ok) return null
  const pkg = asRecord(parsed.data)
  if (!pkg) return null
  const dsh = asRecord(pkg.dsh)
  const bundle = asRecord(dsh?.bundle)
  const rawPatch = bundle?.patch
  const patchPaths =
    typeof rawPatch === 'string' && rawPatch.trim()
      ? [rawPatch.trim()]
      : Array.isArray(rawPatch)
        ? rawPatch.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        : []
  const exportsField = asRecord(pkg.exports)
  const deps = {
    ...asRecord(pkg.dependencies),
    ...asRecord(pkg.peerDependencies),
  }
  const hasClientDep = Object.keys(deps).some((dep) =>
    /^@deepseek-ai\/dsh-client-(?:ui|modules|slots|connection)/.test(dep),
  )
  const hasClientUi =
    Boolean(dsh?.client) ||
    Boolean(exportsField?.['./client']) ||
    pkgName.includes('client-ui') ||
    hasClientDep
  const localized = await readLocalizedMeta(pkgDir, locale)
  return {
    version: nonEmptyString(pkg.version),
    title: localized.title,
    description: localized.description ?? nonEmptyString(pkg.description),
    isBundle: patchPaths.length > 0,
    patchPaths,
    hasClientUi,
  }
}

interface PatchEntryRow {
  id: string | null
  name: string
  disabled: boolean
}

function parsePatchRows(yamlText: string): { rows: PatchEntryRow[]; parseError: string | null } {
  if (!yamlText.trim()) return { rows: [], parseError: null }
  const doc = parseDocument(yamlText, { customTags: [DSH_JS_TAG] })
  if (doc.errors.length > 0) {
    return { rows: [], parseError: doc.errors[0]!.message }
  }
  let plain: unknown
  try {
    plain = doc.toJS()
  } catch (error) {
    return { rows: [], parseError: (error as Error).message }
  }
  if (!Array.isArray(plain)) return { rows: [], parseError: null }

  const rows: PatchEntryRow[] = []
  const collectRow = (value: unknown): void => {
    const entry = asRecord(value)
    if (!entry) return
    if (Array.isArray(entry.insert)) {
      for (const inserted of entry.insert) collectRow(inserted)
      return
    }
    const name = nonEmptyString(entry.name)
    if (!name) return
    rows.push({
      id: nonEmptyString(entry.id),
      name,
      disabled: entry.disabled === true,
    })
  }
  for (const item of plain) collectRow(item)
  return { rows, parseError: null }
}

async function readPatchFile(
  file: string,
): Promise<{ rows: PatchEntryRow[]; parseError: string | null }> {
  try {
    const text = await readFile(file, 'utf8')
    return parsePatchRows(text)
  } catch {
    return { rows: [], parseError: null }
  }
}

interface ProfileManifestData {
  dependencies: Record<string, string>
  bundles: string[]
  parseError: string | null
  exists: boolean
}

async function readProfilePackageJson(profileDir: string): Promise<ProfileManifestData> {
  const result = await readJsonFile(path.join(profileDir, 'package.json'))
  if (!result.ok) {
    return {
      dependencies: {},
      bundles: [],
      parseError: result.missing ? null : result.error,
      exists: !result.missing,
    }
  }
  const obj = asRecord(result.data)
  if (!obj) {
    return {
      dependencies: {},
      bundles: [],
      parseError: 'package.json is not an object',
      exists: true,
    }
  }
  const rawDeps = asRecord(obj.dependencies) ?? {}
  const dependencies: Record<string, string> = {}
  for (const [name, spec] of Object.entries(rawDeps)) {
    if (typeof spec === 'string') dependencies[name] = spec
  }
  const dsh = asRecord(obj.dsh)
  const profile = asRecord(dsh?.profile)
  const bundles = Array.isArray(profile?.bundles)
    ? profile.bundles.filter(
        (item): item is string => typeof item === 'string' && item.trim() !== '',
      )
    : []
  return { dependencies, bundles, parseError: null, exists: true }
}

async function readBundleInsertedPlugins(
  profileDir: string,
  pkgName: string,
  patchPaths: readonly string[],
): Promise<string[]> {
  const pkgDir = path.join(profileDir, 'node_modules', ...pkgName.split('/'))
  const names = new Set<string>()
  for (const rel of patchPaths) {
    const resolved = path.resolve(pkgDir, rel)
    if (!resolved.startsWith(pkgDir + path.sep) && resolved !== pkgDir) continue
    const { rows } = await readPatchFile(resolved)
    for (const row of rows) names.add(row.name)
  }
  return [...names]
}

async function scanProfilePlugins(params: {
  profileDir: string
  homePatchRows: readonly PatchEntryRow[]
  dumpRows: readonly DshConfigDumpRow[]
  skippedPackages: ReadonlySet<string>
  locale: string
}): Promise<{ plugins: DshProfilePlugin[]; warnings: DshPluginWarning[]; exists: boolean }> {
  const { profileDir, homePatchRows, dumpRows, skippedPackages, locale } = params
  const [manifest, profilePatch] = await Promise.all([
    readProfilePackageJson(profileDir),
    readPatchFile(path.join(profileDir, PATCH_FILE)),
  ])
  const warnings: DshPluginWarning[] = []
  if (manifest.parseError) {
    warnings.push({
      plugin: null,
      kind: 'warning',
      message: redactDshPluginDiagnostic(`Invalid profile package.json: ${manifest.parseError}`),
      source: 'config',
    })
  }
  if (profilePatch.parseError) {
    warnings.push({
      plugin: null,
      kind: 'warning',
      message: redactDshPluginDiagnostic(`Invalid ${PATCH_FILE}: ${profilePatch.parseError}`),
      source: 'config',
    })
  }

  const activeBundleSet = new Set(manifest.bundles)
  const packageNames = new Set<string>()
  for (const dep of Object.keys(manifest.dependencies)) {
    if (!CORE_PROFILE_BUNDLES.has(dep)) packageNames.add(dep)
  }
  for (const bundle of manifest.bundles) {
    if (!CORE_PROFILE_BUNDLES.has(bundle)) packageNames.add(bundle)
  }

  const allPatchRows = [...profilePatch.rows, ...homePatchRows]
  const plugins = new Map<string, DshProfilePlugin>()

  for (const pkgName of [...packageNames].sort((a, b) => a.localeCompare(b))) {
    const info = await readInstalledPackageInfo(profileDir, pkgName, locale)
    const spec = manifest.dependencies[pkgName] ?? null
    const inBundles = activeBundleSet.has(pkgName)
    const isSkipped = skippedPackages.has(pkgName)

    let status: DshPluginStatus
    if (isSkipped) {
      status = 'disabled'
    } else if (inBundles) {
      let allDisabledInDump = false
      if (dumpRows.length > 0 && info?.patchPaths.length) {
        const inserted = await readBundleInsertedPlugins(profileDir, pkgName, info.patchPaths)
        if (inserted.length > 0) {
          const matching = dumpRows.filter((row) => inserted.includes(row.name))
          if (matching.length > 0 && matching.every((row) => row.disabled)) {
            allDisabledInDump = true
          }
        }
      }
      status = allDisabledInDump ? 'disabled' : 'enabled'
    } else if (info?.isBundle) {
      status = 'disabled'
    } else {
      const matchingDump = dumpRows.filter(
        (row) => row.name === pkgName || packageBaseName(row.name) === pkgName,
      )
      const matchingPatch = allPatchRows.filter(
        (row) => row.name === pkgName || packageBaseName(row.name) === pkgName,
      )
      if (matchingDump.length > 0) {
        status = matchingDump.some((row) => !row.disabled) ? 'enabled' : 'disabled'
      } else if (matchingPatch.length > 0) {
        status = matchingPatch.some((row) => !row.disabled) ? 'enabled' : 'disabled'
      } else {
        status = 'installed'
      }
    }

    plugins.set(pkgName, {
      name: pkgName,
      version: info?.version ?? spec,
      title: info?.title ?? null,
      description: info?.description ?? null,
      status,
      source: 'bundle',
      ...(info?.hasClientUi ? { hasClientUi: true } : {}),
    })
  }

  // Also include third-party plugins referenced directly via `cordis.patch.yml` or `--dump-config`
  // that are not already represented by a `package.json` dependency or bundle entry.
  const combinedRows: readonly { name: string; disabled: boolean }[] =
    dumpRows.length > 0 ? dumpRows : allPatchRows
  const patchOnly = new Map<string, { enabled: boolean; disabled: boolean }>()
  for (const row of combinedRows) {
    if (isBuiltInPluginName(row.name)) continue
    const base = packageBaseName(row.name)
    if (CORE_PROFILE_BUNDLES.has(base) || plugins.has(base) || plugins.has(row.name)) continue
    const current = patchOnly.get(base) ?? { enabled: false, disabled: false }
    if (row.disabled) current.disabled = true
    else current.enabled = true
    patchOnly.set(base, current)
  }
  for (const [name, state] of [...patchOnly.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const info = await readInstalledPackageInfo(profileDir, name, locale)
    plugins.set(name, {
      name,
      version: info?.version ?? null,
      title: info?.title ?? null,
      description: info?.description ?? null,
      status: state.enabled ? 'enabled' : 'disabled',
      source: 'patch',
      ...(info?.hasClientUi ? { hasClientUi: true } : {}),
    })
  }

  return { plugins: [...plugins.values()], warnings, exists: manifest.exists }
}

async function checkCompatibilityFile(
  profileDir: string,
  home: string,
): Promise<DshPluginWarning[]> {
  const file = path.join(profileDir, COMPATIBILITY_FILE)
  const parsed = await readJsonFile(file)
  if (parsed.ok) return []
  if (parsed.missing) return []
  return [
    {
      plugin: null,
      kind: 'warning',
      message: redactDshPluginDiagnostic(
        `${COMPATIBILITY_FILE} could not be read: ${parsed.error}`,
        home,
      ),
      source: 'config',
    },
  ]
}

function sortProfileNames(names: readonly string[]): string[] {
  return [...names].sort((a, b) => {
    const ai = PREFERRED_PROFILE_ORDER.indexOf(a)
    const bi = PREFERRED_PROFILE_ORDER.indexOf(b)
    if (ai >= 0 && bi >= 0) return ai - bi
    if (ai >= 0) return -1
    if (bi >= 0) return 1
    return a.localeCompare(b)
  })
}

export interface ReadDshDiagnosticsOptions {
  home: string
  version: string | null
  /**
   * Optional static `--dump-config` runner for the active profile. Called only when the active
   * profile already exists on disk so inspecting Settings never creates or alters user profile
   * directories.
   */
  dumpConfig?: (profile: string) => Promise<DumpConfigResult>
  /** Preferred locale (`en` or `zh-CN`) for optional plugin display metadata. */
  locale?: string
}

/**
 * Performs a strictly read-only inspection of the active DeepSeek Harness profile, sibling
 * profiles (such as `desktop` and `web`), and redacted plugin load warnings. Never mutates user
 * profile files or launches restricted profiles.
 */
export async function readDshHarnessDiagnostics(
  options: ReadDshDiagnosticsOptions,
): Promise<DshHarnessDiagnostics> {
  const { home, version, dumpConfig, locale = 'en' } = options
  const profile = dshProfileForVersion(version)
  const supportsPresets = profile === DSH_SDK_PRESET_PROFILE
  const profilesRoot = path.join(home, 'profiles')
  const activeProfileDir = path.join(profilesRoot, profile)

  const [homeStat, activeManifestStat, homePatch] = await Promise.all([
    stat(home).catch(() => null),
    stat(path.join(activeProfileDir, 'package.json')).catch(() => null),
    readPatchFile(path.join(home, PATCH_FILE)),
  ])
  const homeExists = homeStat?.isDirectory() ?? false
  const profileExists = activeManifestStat?.isFile() ?? false

  const configWarnings: DshPluginWarning[] = []
  if (homePatch.parseError) {
    configWarnings.push({
      plugin: null,
      kind: 'warning',
      message: redactDshPluginDiagnostic(`Invalid ~/${PATCH_FILE}: ${homePatch.parseError}`, home),
      source: 'config',
    })
  }

  let dumpRows: DshConfigDumpRow[] = []
  if (profileExists && dumpConfig) {
    const dumpResult = await dumpConfig(profile).catch((): DumpConfigResult => ({
      dump: null,
      stderr: '',
      exitCode: null,
      error: null,
    }))
    if (dumpResult.dump) dumpRows = dumpResult.dump.rows
    if (dumpResult.stderr) {
      configWarnings.push(...extractDshPluginWarnings(dumpResult.stderr, 'config', home))
    } else if (dumpResult.error) {
      configWarnings.push({
        plugin: null,
        kind: 'warning',
        message: redactDshPluginDiagnostic(dumpResult.error, home),
        source: 'config',
      })
    }
  }

  if (profileExists) {
    configWarnings.push(...(await checkCompatibilityFile(activeProfileDir, home)))
  }

  const skippedPackages = new Set<string>(
    configWarnings
      .filter((w) => (w.kind === 'skipped' || w.kind === 'incompatible') && w.plugin !== null)
      .map((w) => w.plugin!),
  )

  const activeScan = await scanProfilePlugins({
    profileDir: activeProfileDir,
    homePatchRows: homePatch.rows,
    dumpRows,
    skippedPackages,
    locale,
  })
  configWarnings.push(...activeScan.warnings)

  const activePluginNames = new Set(activeScan.plugins.map((plugin) => plugin.name))

  // Read-only scan of sibling profiles under `<DSH_HOME>/profiles/`. Never launches `dsh` for them
  // (e.g. `desktop` is Electron-managed and refused by CLI boot).
  const profileEntries = await readdir(profilesRoot, { withFileTypes: true }).catch(() => [])
  const otherProfileNames = sortProfileNames(
    profileEntries
      .filter(
        (entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== profile,
      )
      .map((entry) => entry.name),
  )

  const otherMap = new Map<string, DshOtherProfilePlugin>()
  for (const otherName of otherProfileNames) {
    const otherDir = path.join(profilesRoot, otherName)
    const otherScan = await scanProfilePlugins({
      profileDir: otherDir,
      homePatchRows: [],
      dumpRows: [],
      skippedPackages: new Set(),
      locale,
    })
    for (const plugin of otherScan.plugins) {
      if (activePluginNames.has(plugin.name)) continue
      const existing = otherMap.get(plugin.name)
      if (existing) {
        if (!existing.profiles.includes(otherName)) existing.profiles.push(otherName)
        if (plugin.status === 'enabled') existing.enabledInOther = true
        if (!existing.version && plugin.version) existing.version = plugin.version
        if (!existing.title && plugin.title) existing.title = plugin.title
        if (!existing.description && plugin.description) existing.description = plugin.description
        if (plugin.hasClientUi) existing.hasClientUi = true
      } else {
        otherMap.set(plugin.name, {
          name: plugin.name,
          version: plugin.version,
          title: plugin.title,
          description: plugin.description,
          profiles: [otherName],
          enabledInOther: plugin.status === 'enabled',
          ...(plugin.hasClientUi ? { hasClientUi: true } : {}),
        })
      }
    }
  }

  const otherProfilePlugins = [...otherMap.values()].sort((a, b) => a.name.localeCompare(b.name))
  const runtimeWarnings = getDshRuntimeWarnings(home)
  const warnings = mergeWarnings(configWarnings, runtimeWarnings)

  return {
    profile,
    supportsPresets,
    homeExists,
    profileExists,
    activePlugins: activeScan.plugins,
    otherProfilePlugins,
    otherProfiles: otherProfileNames,
    warnings,
    scannedAt: Date.now(),
  }
}

/** Resolves DeepSeek Harness profile and read-only diagnostics hooks for `AgentManager.details`. */
export function dshDetailsContext(
  slot: {
    def: { id: string }
    h: { detection: Detection | null; binaryVersion: string | null }
    runtime: { init: { version: string | null } } | null
  },
  env: Readonly<Record<string, string | undefined>>,
  chosen: string | null,
  locale: string,
): { dshProfile?: DshSdkProfile; readDshDiagnostics?: () => Promise<DshHarnessDiagnostics> } {
  if (slot.def.id !== 'deepseek') return {}
  const detection = slot.h.detection
  const adapter = detection?.state === 'available' ? detection.adapter : null
  const version =
    slot.runtime?.init.version ??
    detection?.cli?.version ??
    slot.h.binaryVersion ??
    (adapter?.current ?? adapter?.fallback)?.version ??
    (detection?.state === 'available' ? (detection.spec?.version ?? null) : null)
  const spec =
    detection?.state === 'available' ? (detection.spec ?? adapter?.fallback?.spec ?? null) : null
  const fullEnv = chosen ? { ...env, DSH_HOME: chosen } : env
  return {
    dshProfile: dshProfileForVersion(version),
    readDshDiagnostics: () =>
      readDshHarnessDiagnostics({
        home: dshHome(fullEnv),
        version,
        locale,
        ...(spec ? { dumpConfig: (profile) => spawnDshDumpConfig(spec, fullEnv, profile) } : {}),
      }),
  }
}
