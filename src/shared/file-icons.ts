// File-type icons from Material Icon Theme (MIT,
// https://github.com/material-extensions/vscode-material-icon-theme), resolved the way VS Code
// resolves a file icon theme: file names, then extensions longest first, then the default.
// Extends the built-in map with conflict-free MATLAB extensions and context-aware `.m`
// disambiguation (MATLAB vs Objective-C vs neutral generic file icon).

type Names = Record<string, string>

export interface IconManifest {
  file: string
  folder: string
  folderExpanded: string
  fileNames: Names
  fileExtensions: Names
  folderNames: Names
  folderNamesExpanded: Names
  light?: Partial<
    Record<'fileNames' | 'fileExtensions' | 'folderNames' | 'folderNamesExpanded', Names>
  >
}

/** Built-in file-extension icon overrides for types not mapped with dedicated icons upstream. */
export const CUSTOM_FILE_ICON_EXTENSIONS: Readonly<Record<string, string>> = {
  ets: 'ets',
  'd.ets': 'ets-def',
  // MATLAB & Simulink extensions without upstream conflicts (`.fig` stays `figma`, `.slx` stays
  // `simulink`, `.p` stays `prolog`).
  mlx: 'matlab',
  mat: 'matlab',
  mdl: 'matlab',
  mlapp: 'matlab',
  mltbx: 'matlab',
  mlpkginstall: 'matlab',
  mldatx: 'matlab',
  asv: 'matlab',
}

type MapKey = 'fileNames' | 'fileExtensions' | 'folderNames' | 'folderNamesExpanded'

const AMBIGUOUS_M_RE = /(?:^|[\\/])[^\\/]+\.m$/i
const HOST_PREFIX_RE = /^kettu-host:[^:]+:/i
const OBJC_CATEGORY_M_RE = /^[a-z0-9_]+\+[a-z0-9_]+\.m$/
const MATLAB_PACKAGE_DIR_RE = /^\+[a-z][a-z0-9_]*$/
const MATLAB_MEX_EXT_RE = /\.mex(?:w32|w64|a64|glx|maci64|maca64|maci|s64)?$/

const MATLAB_SPECIAL_M_FILES = new Set(['startup.m', 'finish.m', 'contents.m'])

const MATLAB_STRONG_EXTS = new Set([
  'mlx',
  'mat',
  'slx',
  'mdl',
  'asv',
  'mlapp',
  'mltbx',
  'mlpkginstall',
  'mldatx',
  'sldd',
  'slxc',
  'slxp',
  'mn',
])

const OBJC_STRONG_EXTS = new Set([
  'mm',
  'xcodeproj',
  'xcworkspace',
  'pbxproj',
  'podspec',
  'pch',
  'xib',
  'storyboard',
  'modulemap',
  'xcassets',
  'entitlements',
  'swift',
])

const OBJC_STRONG_FOLDER_EXTS = new Set([
  'xcodeproj',
  'xcworkspace',
  'xcassets',
  'lproj',
  'framework',
  'xcframework',
])

const OBJC_STRONG_NAMES = new Set([
  'podfile',
  'podfile.lock',
  'package.swift',
  'info.plist',
  'module.modulemap',
])

const C_SOURCE_EXTS = new Set(['c', 'cpp', 'cc', 'cxx', 'c++', 'cp'])
const MATHEMATICA_EXTS = new Set(['wl', 'wls', 'nb'])

interface DirSignals {
  matlab: boolean
  matlabSoftFig: boolean
  objc: boolean
  unpairedHeader: boolean
  mathematica: boolean
  headers: Set<string>
  cSources: Set<string>
  mFiles: Set<string>
}

export interface MContextIndex {
  readonly dirs: ReadonlyMap<string, DirSignals>
  readonly root: DirSignals
}

export interface IconResolveOptions {
  open?: boolean
  light?: boolean
  /** Optional project root to normalize absolute target/context paths into project-relative space. */
  projectPath?: string | null
  /** Pre-indexed context for `.m` disambiguation (for example cached from a project's file list). */
  mContext?: MContextIndex | null
  /** Additional sibling file paths (such as files in a changes card) for `.m` disambiguation. */
  contextPaths?: readonly string[]
  /** Additional known folder paths for `.m` disambiguation. */
  contextFolders?: readonly string[]
}

/** Fast check for whether a path is a `.m` file that requires language disambiguation. */
export function isAmbiguousMFile(path: string): boolean {
  return AMBIGUOUS_M_RE.test(path)
}

function normalizePath(raw: string, projectPrefix: string | null): string {
  const stripped = raw.replace(HOST_PREFIX_RE, '').replace(/\\/g, '/').toLowerCase()
  const collapsed = stripped.replace(/\/+$/g, '').replace(/^\.\//, '')
  if (projectPrefix !== null && collapsed.startsWith(projectPrefix)) {
    return collapsed.slice(projectPrefix.length)
  }
  return collapsed
}

function normalizeProjectPrefix(projectPath: string | null | undefined): string | null {
  if (!projectPath) return null
  const clean = projectPath
    .replace(HOST_PREFIX_RE, '')
    .replace(/\\/g, '/')
    .toLowerCase()
    .replace(/\/+$/g, '')
  return clean ? `${clean}/` : null
}

function splitPath(normalized: string): { dir: string; name: string; segments: string[] } {
  const segments = normalized.split('/').filter(Boolean)
  const name = segments.at(-1) ?? ''
  const dir = segments.length > 1 ? segments.slice(0, -1).join('/') : ''
  return { dir, name, segments }
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1) : ''
}

function stemOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

function createDirSignals(): DirSignals {
  return {
    matlab: false,
    matlabSoftFig: false,
    objc: false,
    unpairedHeader: false,
    mathematica: false,
    headers: new Set(),
    cSources: new Set(),
    mFiles: new Set(),
  }
}

function getOrCreateDir(dirs: Map<string, DirSignals>, dir: string): DirSignals {
  let entry = dirs.get(dir)
  if (!entry) {
    entry = createDirSignals()
    dirs.set(dir, entry)
  }
  return entry
}

function ancestorDirs(dir: string): string[] {
  const result: string[] = []
  let current = dir
  while (true) {
    result.push(current)
    if (current === '') break
    const slash = current.lastIndexOf('/')
    current = slash >= 0 ? current.slice(0, slash) : ''
  }
  return result
}

function markAncestors(
  dirs: Map<string, DirSignals>,
  dir: string,
  flag: 'matlab' | 'matlabSoftFig' | 'objc' | 'unpairedHeader' | 'mathematica',
): void {
  for (const scope of ancestorDirs(dir)) {
    getOrCreateDir(dirs, scope)[flag] = true
  }
}

function isMatlabSpecialPath(segments: readonly string[], name: string): boolean {
  if (MATLAB_SPECIAL_M_FILES.has(name)) return true
  for (let i = 0; i < segments.length - 1; i++) {
    if (MATLAB_PACKAGE_DIR_RE.test(segments[i]!)) return true
  }
  const parent = segments.length >= 2 ? segments[segments.length - 2]! : ''
  if (parent.startsWith('@') && parent.length > 1 && stemOf(name) === parent.slice(1)) {
    return true
  }
  return false
}

function addFileSignal(dirs: Map<string, DirSignals>, normalized: string): void {
  if (!normalized) return
  const { dir, name, segments } = splitPath(normalized)
  if (!name) return

  // Folder-like ancestor segments (e.g. `MyApp.xcodeproj/project.pbxproj` or `+pkg/foo.m`).
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!
    const segExt = extensionOf(seg)
    const segParent = i > 0 ? segments.slice(0, i).join('/') : ''
    if (OBJC_STRONG_FOLDER_EXTS.has(segExt)) {
      markAncestors(dirs, segParent, 'objc')
    } else if (MATLAB_PACKAGE_DIR_RE.test(seg)) {
      markAncestors(dirs, segParent, 'matlab')
    }
  }

  const ext = extensionOf(name)
  const dirEntry = getOrCreateDir(dirs, dir)

  if (ext === 'h') {
    dirEntry.headers.add(stemOf(name))
  } else if (C_SOURCE_EXTS.has(ext)) {
    dirEntry.cSources.add(stemOf(name))
  } else if (ext === 'm') {
    dirEntry.mFiles.add(stemOf(name))
    if (isMatlabSpecialPath(segments, name)) markAncestors(dirs, dir, 'matlab')
    if (OBJC_CATEGORY_M_RE.test(name)) markAncestors(dirs, dir, 'objc')
  }

  if (MATLAB_STRONG_EXTS.has(ext) || MATLAB_MEX_EXT_RE.test(name)) {
    markAncestors(dirs, dir, 'matlab')
  } else if (ext === 'fig') {
    markAncestors(dirs, dir, 'matlabSoftFig')
  }

  if (OBJC_STRONG_NAMES.has(name) || OBJC_STRONG_EXTS.has(ext)) {
    markAncestors(dirs, dir, 'objc')
  }

  if (MATHEMATICA_EXTS.has(ext)) {
    markAncestors(dirs, dir, 'mathematica')
  }
}

function addFolderSignal(dirs: Map<string, DirSignals>, normalized: string): void {
  if (!normalized) return
  const { name, segments } = splitPath(normalized)
  if (!name) return
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    const segExt = extensionOf(seg)
    const parent = i > 0 ? segments.slice(0, i).join('/') : ''
    if (OBJC_STRONG_FOLDER_EXTS.has(segExt)) {
      markAncestors(dirs, parent, 'objc')
    } else if (MATLAB_PACKAGE_DIR_RE.test(seg)) {
      markAncestors(dirs, parent, 'matlab')
    }
  }
}

function finalizeHeaders(dirs: Map<string, DirSignals>): void {
  for (const [dir, scope] of [...dirs.entries()]) {
    if (scope.headers.size === 0) continue
    let pairedWithM = false
    let hasUnpaired = false
    for (const stem of scope.headers) {
      if (scope.mFiles.has(stem)) {
        pairedWithM = true
        break
      }
      if (!scope.cSources.has(stem)) {
        hasUnpaired = true
      }
    }
    if (pairedWithM) markAncestors(dirs, dir, 'objc')
    else if (hasUnpaired) markAncestors(dirs, dir, 'unpairedHeader')
  }
}

function cloneDirs(base: MContextIndex): Map<string, DirSignals> {
  const dirs = new Map<string, DirSignals>()
  for (const [dir, scope] of base.dirs) {
    dirs.set(dir, {
      matlab: scope.matlab,
      matlabSoftFig: scope.matlabSoftFig,
      objc: scope.objc,
      unpairedHeader: scope.unpairedHeader,
      mathematica: scope.mathematica,
      headers: new Set(scope.headers),
      cSources: new Set(scope.cSources),
      mFiles: new Set(scope.mFiles),
    })
  }
  return dirs
}

/** Builds a reusable directory-scoped index of MATLAB vs Objective-C signals for a project. */
export function buildMContextIndex(
  paths: Iterable<string>,
  folders: Iterable<string> = [],
  projectPath?: string | null,
): MContextIndex {
  const prefix = normalizeProjectPrefix(projectPath)
  const dirs = new Map<string, DirSignals>()
  const root = createDirSignals()
  dirs.set('', root)
  for (const file of paths) addFileSignal(dirs, normalizePath(file, prefix))
  for (const folder of folders) addFolderSignal(dirs, normalizePath(folder, prefix))
  finalizeHeaders(dirs)
  return { dirs, root }
}

/** Extends an existing project context index with additional sibling paths (e.g. a change list). */
export function extendMContextIndex(
  base: MContextIndex | null | undefined,
  extraPaths: readonly string[] | undefined,
  extraFolders?: readonly string[],
  projectPath?: string | null,
): MContextIndex | null {
  const hasExtra = (extraPaths?.length ?? 0) > 0 || (extraFolders?.length ?? 0) > 0
  if (!hasExtra) return base ?? null
  if (!base) return buildMContextIndex(extraPaths ?? [], extraFolders ?? [], projectPath)
  const prefix = normalizeProjectPrefix(projectPath)
  const dirs = cloneDirs(base)
  const root = getOrCreateDir(dirs, '')
  for (const file of extraPaths ?? []) addFileSignal(dirs, normalizePath(file, prefix))
  for (const folder of extraFolders ?? []) addFolderSignal(dirs, normalizePath(folder, prefix))
  finalizeHeaders(dirs)
  return { dirs, root }
}

/**
 * Resolves an ambiguous `.m` file to `'matlab'`, `'objective-c'`, or `null` (use generic file
 * icon). Prefers narrowest directory scope first so mixed repos disambiguate cleanly, and returns
 * `null` when signals are absent or contradictory to avoid mislabeling either language.
 */
export function disambiguateMFile(
  path: string,
  context: MContextIndex | null | undefined,
  projectPath?: string | null,
): 'matlab' | 'objective-c' | null {
  const normalized = normalizePath(path, normalizeProjectPrefix(projectPath))
  const { dir, name, segments } = splitPath(normalized)
  if (extensionOf(name) !== 'm') return null
  const stem = stemOf(name)

  // 1. Target-specific decisive signals.
  if (context?.dirs.get(dir)?.headers.has(stem)) return 'objective-c'
  if (OBJC_CATEGORY_M_RE.test(name)) return 'objective-c'
  if (isMatlabSpecialPath(segments, name)) return 'matlab'
  if (!context) return null

  // 2. Strong signals from narrowest directory up to project root.
  for (const scopeDir of ancestorDirs(dir)) {
    const scope = context.dirs.get(scopeDir)
    if (!scope) continue
    if (scope.matlab && !scope.objc) return 'matlab'
    if (scope.objc && !scope.matlab) return 'objective-c'
    if (scope.matlab && scope.objc) return null
    if (scope.mathematica) return null
  }

  // 3. Soft tie-breakers when no strong signal appeared anywhere in the project.
  const { root } = context
  if (root.mathematica) return null
  if (root.matlabSoftFig && !root.unpairedHeader) return 'matlab'
  if (root.unpairedHeader && !root.matlabSoftFig) return 'objective-c'
  return null
}

/** The manifest's maps with lower-case keys, since names match without regard to case. */
export function indexManifest(manifest: IconManifest): IconManifest {
  const lower = (names: Names | undefined): Names =>
    Object.fromEntries(Object.entries(names ?? {}).map(([key, id]) => [key.toLowerCase(), id]))
  const keys: MapKey[] = ['fileNames', 'fileExtensions', 'folderNames', 'folderNamesExpanded']
  return {
    file: manifest.file,
    folder: manifest.folder,
    folderExpanded: manifest.folderExpanded,
    fileNames: lower(manifest.fileNames),
    fileExtensions: lower(manifest.fileExtensions),
    folderNames: lower(manifest.folderNames),
    folderNamesExpanded: lower(manifest.folderNamesExpanded),
    light: Object.fromEntries(keys.map((key) => [key, lower(manifest.light?.[key])])),
  }
}

/**
 * The icon for a project-relative (or absolute) path, from an indexed manifest. A name can also
 * match with its parent folder, such as `.github/workflows`; the light theme has its own icons for
 * a few. Ambiguous `.m` files are disambiguated using project/sibling context rather than blindly
 * binding to Objective-C.
 */
export function iconId(
  manifest: IconManifest,
  path: string,
  kind: 'file' | 'folder',
  {
    open = false,
    light = false,
    projectPath,
    mContext,
    contextPaths,
    contextFolders,
  }: IconResolveOptions = {},
): string {
  const parts = path
    .replace(HOST_PREFIX_RE, '')
    .replace(/\\/g, '/')
    .toLowerCase()
    .split('/')
    .filter(Boolean)
  const name = parts.at(-1) ?? ''
  const parent = parts.at(-2)
  const find = (key: MapKey, value: string): string | undefined =>
    (light ? manifest.light?.[key]?.[value] : undefined) ?? manifest[key][value]
  const named = (key: MapKey): string | undefined =>
    (parent !== undefined ? find(key, `${parent}/${name}`) : undefined) ?? find(key, name)

  if (kind === 'folder') {
    return (
      named(open ? 'folderNamesExpanded' : 'folderNames') ??
      (open ? manifest.folderExpanded : manifest.folder)
    )
  }
  const byName = named('fileNames')
  if (byName) return byName
  for (let dot = name.indexOf('.'); dot !== -1; dot = name.indexOf('.', dot + 1)) {
    const ext = name.slice(dot + 1)
    if (ext === 'm') {
      const effectiveContext = extendMContextIndex(
        mContext,
        contextPaths,
        contextFolders,
        projectPath,
      )
      const resolved = disambiguateMFile(path, effectiveContext, projectPath)
      if (resolved === 'matlab') return 'matlab'
      if (resolved === 'objective-c') return find('fileExtensions', 'm') ?? 'objective-c'
      return manifest.file
    }
    const byExtension = find('fileExtensions', ext)
    if (byExtension) return byExtension
  }
  return manifest.file
}
