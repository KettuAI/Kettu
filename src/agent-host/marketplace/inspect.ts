// Smart inspection for GitHub repositories and local folders/files: discovers single or multiple
// installable/publishable Kettu assets (plugins, themes, skills, workflows, MCP servers) while
// enforcing tarball/zip size bounds, safe paths, and symlink rejection.

import { COMPONENTS_DIR } from '@shared/theme-components/files'
import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { crc32 } from 'node:zlib'
import type JSZip from 'jszip'
import {
  AVATAR_PACK_MANIFEST,
  AVATAR_PACK_MAX_BYTES,
  AVATAR_PACK_MAX_FILES,
  validateAvatarPackFiles,
} from '@shared/avatar-packs'
import { CARD_LIMITS, CARD_MANIFEST } from '@shared/market-cards'
import type { HostThemeInstallFile } from '@shared/host-control'
import {
  isProgramFile,
  type MarketInspectGithubResult,
  type MarketInspectItem,
  type MarketInspectLocalResult,
  type MarketInspectSummary,
  type PublishCandidate,
} from '@shared/market-inspect'
import { isReadmeFile, LISTING_FILE } from '@shared/listing-manifest'
import { PUBLISH_LIMITS, toHandle, type PublishableKind } from '@shared/market-publish'
import { displayTitle } from '@shared/marketplace'
import { validateThemePackage } from '@shared/theme-package'
import {
  THEME_PACKAGE_MAX_BYTES,
  THEME_PACKAGE_MAX_FILES,
  type ThemeFileError,
  type ThemeGithubSource,
  type ThemeMode,
} from '@shared/themes'
import { WORKFLOW_FILE_BYTES } from '@shared/workflow'
import { hostFetch } from '../network'
import { HostError } from '../errors'
import { t, tSettings } from '../i18n'
import { HARNESS_MANIFESTS } from '../plugins/convert'
import { readPublished } from '../plugins/local-package'
import { MANIFEST_FILE, readPackage, safePackagePath, type PackageFile } from '../plugins/package'
import { parseWorkflow, problemText } from '../workflow/format'
import { frontmatter } from './frontmatter'
import { parseServerJson, SERVER_JSON_MAX_BYTES } from './server-json'
import { allowedTools, SKILL_FILE, SKILL_MD_BYTES, importedSkillFields } from './skill-catalog'
import { commitAt, filesAt, treeAt } from './github-tree'
import type { KeepArchive, UnpackedFile } from './skill-copies'
import { isIgnoredSkillEntry } from './ignored-entries'
import { skillDirs } from './skills'
import {
  DEFAULT_GITHUB_REF,
  archiveTooLarge,
  downloadTarball,
  folderFiles,
  githubOriginUrl,
  githubSource,
  readTarball,
  tarballUrl,
  type GithubSource,
  type TarFile,
  type TarLimits,
  type Tarball,
} from './tarball'
import { inspectCardFiles } from './inspect-card'

export const INSPECT_TAR_LIMITS: TarLimits = {
  downloadBytes: 30 * 1024 * 1024,
  unpackedBytes: 60 * 1024 * 1024,
  timeoutMs: 30_000,
}

const MAX_DISCOVER_DEPTH = 4
const MAX_LOCAL_DEPTH = 3
const MAX_DISCOVER_ITEMS = 50
/** How many folders of an archive with several plugins its problem names. */
const MAX_NAMED_FOLDERS = 5
const MANIFEST_SNIFF_BYTES = 1024 * 1024

const IGNORED_DIRS = new Set([
  '.git',
  '.github',
  '.gitlab',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'target',
  'vendor',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  '__MACOSX',
])

const NON_THEME_JSON = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'jsconfig.json',
  'manifest.json',
  'plugin.json',
  'server.json',
  'composer.json',
  'biome.json',
  'turbo.json',
  '.eslintrc.json',
  '.prettierrc.json',
  'deno.json',
  'jsr.json',
])

const SHORTHAND_REPO = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/

/** A release's page; its tag may hold slashes, which GitHub escapes or not. */
const RELEASE_PAGE = /^(?:https:\/\/)?github\.com\/([^/]+)\/([^/]+)\/releases\/tag\/([^?#]+)$/i
const TAG = /^[A-Za-z0-9_@+-][A-Za-z0-9_.@+/-]{0,254}$/

export interface ParsedGithubInput extends GithubSource {
  /** The tag, when the address is a release's page; `ref` then names it. */
  tag: string | null
  /** Exact repository-relative file path when the user pasted a `/blob/<ref>/<file>` URL. */
  blobFile: string | null
  canonicalUrl: string
}

/**
 * Parses `owner/repo`, `github.com/owner/repo...`, or full `https://github.com/...` URLs
 * (including `/tree/<ref>/<subpath>`, `/blob/<ref>/<file>` and `/releases/tag/<tag>`). Returns
 * null on invalid input or unsafe path segments.
 */
export function parseGithubInput(raw: string): ParsedGithubInput | null {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed || trimmed.length > 2048 || trimmed.includes('\0') || trimmed.includes('\\')) {
    return null
  }
  const release = RELEASE_PAGE.exec(trimmed)
  if (release) return releaseInput(release[1]!, release[2]!, release[3]!)
  // Reject dot/traversal segments before WHATWG URL normalization can collapse them.
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(trimmed) || /%2e%2e|%2f|%5c/i.test(trimmed)) {
    return null
  }
  let normalized = trimmed
  const short = SHORTHAND_REPO.exec(trimmed)
  if (short) {
    const [, owner, repo] = short
    if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
      return null
    }
    normalized = `https://github.com/${owner}/${repo}`
  } else if (/^github\.com\//i.test(trimmed)) {
    normalized = `https://${trimmed}`
  }

  const parsed = githubSource(normalized)
  if (!parsed) return null

  // Recover the exact file path when a `/blob/<ref>/<file>` URL was supplied.
  let blobFile: string | null = null
  const url = URL.parse(normalized)
  if (url) {
    const parts = url.pathname
      .split('/')
      .filter((part) => part !== '')
      .map((part) => {
        try {
          return decodeURIComponent(part)
        } catch {
          return null
        }
      })
    if (parts.some((p) => p === null)) return null
    const cleanParts = parts as string[]
    if (cleanParts[2] === 'blob' && cleanParts.length >= 5) {
      const rest = cleanParts.slice(4)
      if (rest.some((part) => part === '.' || part === '..' || part.includes('\\'))) return null
      blobFile = rest.join('/')
    }
  }

  return {
    ...parsed,
    tag: null,
    blobFile,
    canonicalUrl: githubOriginUrl(parsed, parsed.path),
  }
}

function releaseInput(owner: string, repo: string, encoded: string): ParsedGithubInput | null {
  let tag: string
  try {
    tag = decodeURIComponent(encoded)
  } catch {
    return null
  }
  const repository = githubSource(`https://github.com/${owner}/${repo}`)
  if (!repository || repository.path !== '' || !TAG.test(tag)) return null
  if (tag.split('/').some((part) => part === '' || part === '.' || part === '..')) return null
  const source = { ...repository, ref: tag }
  return { ...source, tag, blobFile: null, canonicalUrl: githubOriginUrl(source) }
}

/** Canonical GitHub `/blob/<ref>/<file>` URL suitable for workflow and single-file theme loaders. */
export function githubBlobUrl(
  source: Pick<GithubSource, 'owner' | 'repo' | 'ref'>,
  commit: string | null,
  filePath: string,
): string {
  const ref = source.ref ?? commit ?? DEFAULT_GITHUB_REF
  const encodedPath = filePath
    .split('/')
    .filter((part) => part !== '')
    .map(encodeURIComponent)
    .join('/')
  return `https://github.com/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/blob/${encodeURIComponent(ref)}/${encodedPath}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function utf8(data: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    return null
  }
}

function swatchOf(theme: {
  light?: { colors: Record<string, string | undefined> }
  dark?: { colors: Record<string, string | undefined> }
}): { bg?: string; fg?: string } | undefined {
  const variant = theme.dark ?? theme.light
  if (!variant) return undefined
  const bg = variant.colors['bg-app'] ?? variant.colors['bg-surface']
  const fg = variant.colors['text-primary'] ?? variant.colors['primary-from']
  return bg || fg ? { ...(bg ? { bg } : {}), ...(fg ? { fg } : {}) } : undefined
}

function modesOf(theme: { light?: unknown; dark?: unknown }): ThemeMode[] {
  const modes: ThemeMode[] = []
  if (theme.light) modes.push('light')
  if (theme.dark) modes.push('dark')
  return modes
}

function itemKey(kind: PublishableKind, subpath: string): string {
  return `${kind}:${subpath || '.'}`
}

function dirHasTarballLink(tarball: Tarball, folder: string): string | null {
  const prefix = folder === '' ? '' : `${folder}/`
  return tarball.links.find((link) => link === folder || link.startsWith(prefix)) ?? null
}

function filterThemePackageFiles<T extends { path: string }>(files: readonly T[]): T[] {
  return files.filter(
    (file) =>
      file.path === 'theme.json' ||
      file.path === 'theme.css' ||
      file.path.startsWith('assets/') ||
      file.path.startsWith(COMPONENTS_DIR) ||
      file.path === LISTING_FILE ||
      isReadmeFile(file.path),
  )
}

function filesUnderDir(tarball: Tarball, folder: string): TarFile[] {
  const prefix = folder === '' ? '' : `${folder}/`
  return tarball.files
    .filter((file) => file.path.startsWith(prefix))
    .map((file) => ({ ...file, path: file.path.slice(prefix.length) }))
}

function inspectPluginFiles(
  files: readonly PackageFile[],
  subpath: string,
  appVersion: string,
  fallbackName: string,
  linkFound: string | null,
  read = readPackage,
): MarketInspectItem {
  const bytes = files.reduce((sum, file) => sum + file.data.length, 0)
  if (linkFound !== null) {
    return {
      key: itemKey('agent-plugin', subpath),
      kind: 'agent-plugin',
      name: fallbackName,
      version: null,
      description: null,
      subpath,
      summary: { fileCount: files.length, bytes },
      valid: false,
      problem: `Symlinks are not allowed (${linkFound})`,
    }
  }
  try {
    const pkg = read(files, appVersion)
    const { contents } = pkg
    return {
      key: itemKey('agent-plugin', subpath),
      kind: 'agent-plugin',
      name: contents.titles.en ?? contents.title,
      slug: toHandle(contents.name),
      version: contents.version ?? null,
      description: contents.description || null,
      subpath,
      summary: {
        script: Boolean(contents.script),
        tools: contents.tools.length,
        views: contents.views.length,
        permissions: contents.permissions,
        fileCount: files.length,
        bytes,
      },
      valid: true,
    }
  } catch (error) {
    return {
      key: itemKey('agent-plugin', subpath),
      kind: 'agent-plugin',
      name: fallbackName,
      version: null,
      description: null,
      subpath,
      summary: { fileCount: files.length, bytes },
      valid: false,
      problem: (error as Error).message,
    }
  }
}

function formatThemeFileError(error: ThemeFileError): string {
  let message: string
  switch (error.code) {
    case 'invalid-field':
    case 'invalid-color':
      message = tSettings(`appearance.theme.errors.${error.code}`, { path: error.path })
      break
    case 'missing-variant':
      message = tSettings('appearance.theme.errors.missing-variant', { variant: error.variant })
      break
    case 'newer-kettu':
      message = tSettings('appearance.theme.errors.newer-kettu', { version: error.version })
      break
    case 'missing-asset':
      message = tSettings('appearance.theme.errors.missing-asset', { asset: error.asset })
      break
    case 'css-at-rule':
      message = tSettings('appearance.theme.errors.css-at-rule', { rule: error.rule })
      break
    default:
      message = tSettings(`appearance.theme.errors.${error.code}`)
      break
  }
  const readable = message.replace(/^it\b/, 'It')
  if ('file' in error && error.file) {
    const loc = error.line ? `${error.file}:${error.line}` : error.file
    return `${readable} (${loc})`
  }
  return readable
}

function inspectThemeFiles(
  files: readonly { path: string; data: Buffer }[],
  subpath: string,
  fallbackName: string,
  linkFound: string | null,
  isFile = false,
): MarketInspectItem {
  const bytes = files.reduce((sum, file) => sum + file.data.length, 0)
  if (linkFound !== null) {
    return {
      key: itemKey('theme', subpath),
      kind: 'theme',
      name: fallbackName,
      version: null,
      description: null,
      subpath,
      isFile,
      summary: { fileCount: files.length, bytes },
      valid: false,
      problem: `Symlinks are not allowed (${linkFound})`,
    }
  }
  const checked = validateThemePackage(files)
  if (!checked.ok) {
    return {
      key: itemKey('theme', subpath),
      kind: 'theme',
      name: fallbackName,
      version: null,
      description: null,
      subpath,
      isFile,
      summary: { fileCount: files.length, bytes },
      valid: false,
      problem: formatThemeFileError(checked.error),
    }
  }
  const { theme, format, cssText, assets } = checked.pkg
  const hasFonts = [...assets.values()].some((kind) => kind === 'font')
  const summary: MarketInspectSummary = {
    format,
    modes: modesOf(theme),
    options: theme.options?.length ?? 0,
    hasFonts,
    hasCss: cssText !== null,
    swatch: swatchOf(theme),
    fileCount: files.length,
    bytes,
  }
  return {
    key: itemKey('theme', subpath),
    kind: 'theme',
    name: theme.name,
    slug: toHandle(theme.name),
    version: theme.version ?? null,
    description: theme.description ?? null,
    subpath,
    isFile,
    summary,
    valid: true,
  }
}

/** A Bot avatar pack: a folder with `avatars.json` and its images, checked as installing checks it. */
function inspectAvatarPackFiles(
  files: readonly { path: string; data: Buffer }[],
  subpath: string,
  fallbackName: string,
  linkFound: string | null,
): MarketInspectItem {
  const bytes = files.reduce((sum, file) => sum + file.data.length, 0)
  const base = {
    key: itemKey('avatar-pack', subpath),
    kind: 'avatar-pack' as const,
    subpath,
    summary: { fileCount: files.length, bytes },
  }
  if (linkFound !== null) {
    return {
      ...base,
      name: fallbackName,
      version: null,
      description: null,
      valid: false,
      problem: `Symlinks are not allowed (${linkFound})`,
    }
  }
  const checked = validateAvatarPackFiles(
    files.map((file) => ({ path: file.path, bytes: new Uint8Array(file.data) })),
  )
  if (!checked.ok) {
    const first = checked.problems[0]
    return {
      ...base,
      name: fallbackName,
      version: null,
      description: null,
      valid: false,
      problem: first ? `${first.message} (${first.path})` : 'Invalid avatar pack',
    }
  }
  const { manifest } = checked
  return {
    ...base,
    name: manifest.name,
    slug: manifest.id,
    version: manifest.version,
    description: manifest.description || null,
    valid: true,
  }
}

function inspectSkillFiles(
  files: readonly { path: string; data: Buffer }[],
  subpath: string,
  fallbackName: string,
  linkFound: string | null,
): MarketInspectItem {
  const bytes = files.reduce((sum, file) => sum + file.data.length, 0)
  if (linkFound !== null) {
    return {
      key: itemKey('skill', subpath),
      kind: 'skill',
      name: fallbackName,
      version: null,
      description: null,
      subpath,
      summary: { fileCount: files.length, bytes },
      valid: false,
      problem: `Symlinks are not allowed (${linkFound})`,
    }
  }
  const skillFile = files.find((file) => file.path === SKILL_FILE)
  if (!skillFile) {
    return {
      key: itemKey('skill', subpath),
      kind: 'skill',
      name: fallbackName,
      version: null,
      description: null,
      subpath,
      summary: { fileCount: files.length, bytes },
      valid: false,
      problem: `Missing ${SKILL_FILE}`,
    }
  }
  const text = skillFile.data.subarray(0, SKILL_MD_BYTES).toString('utf8')
  try {
    const fields = importedSkillFields(text, fallbackName)
    const script = files.some((file) => isProgramFile(file.path))
    return {
      key: itemKey('skill', subpath),
      kind: 'skill',
      name: fields.displayName ?? fields.declared,
      slug: toHandle(fields.declared),
      ...(fields.displayName === null ? {} : { installName: fields.name }),
      version: null,
      description: fields.description,
      subpath,
      summary: { fileCount: files.length, bytes, allowedTools: allowedTools(text), script },
      valid: true,
    }
  } catch (error) {
    const fm = frontmatter(text)
    const rawName = cleanText(fm.name) ?? fallbackName
    return {
      key: itemKey('skill', subpath),
      kind: 'skill',
      name: rawName,
      slug: toHandle(rawName),
      version: null,
      description: cleanText(fm.description),
      subpath,
      summary: { fileCount: files.length, bytes },
      valid: false,
      problem: (error as Error).message,
    }
  }
}

/** A skill found on GitHub, refused without an identifier: its install has no step to type one. */
function named(item: MarketInspectItem): MarketInspectItem {
  if (!item.valid || item.installName !== null) return item
  return { ...item, valid: false, problem: t('marketSkills.badName', { name: item.name }) }
}

function inspectServerFile(
  file: { path: string; data: Buffer },
  subpath: string,
  fallbackName: string,
  linkFound: string | null,
  isFile = false,
): MarketInspectItem {
  if (linkFound !== null) {
    return {
      key: itemKey('mcp-server', subpath),
      kind: 'mcp-server',
      name: fallbackName,
      version: null,
      description: null,
      subpath,
      isFile,
      valid: false,
      problem: `Symlinks are not allowed (${linkFound})`,
    }
  }
  if (file.data.length > SERVER_JSON_MAX_BYTES) {
    return {
      key: itemKey('mcp-server', subpath),
      kind: 'mcp-server',
      name: fallbackName,
      version: null,
      description: null,
      subpath,
      isFile,
      valid: false,
      problem: 'server.json exceeds size limit.',
    }
  }
  try {
    const raw = JSON.parse(file.data.toString('utf8').replace(/^\uFEFF/, '')) as unknown
    const parsed = parseServerJson(raw, fallbackName)
    if (!parsed.ok) {
      return {
        key: itemKey('mcp-server', subpath),
        kind: 'mcp-server',
        name: parsed.name,
        ...(parsed.slug !== undefined ? { slug: parsed.slug } : {}),
        version: parsed.version,
        description: parsed.description,
        subpath,
        isFile,
        summary: { fileCount: 1, bytes: file.data.length },
        valid: false,
        problem: parsed.problem,
      }
    }
    return {
      key: itemKey('mcp-server', subpath),
      kind: 'mcp-server',
      name: parsed.name,
      slug: parsed.slug,
      version: parsed.version,
      description: parsed.description,
      subpath,
      isFile,
      mcpConfigText: parsed.configText,
      summary: { fileCount: 1, bytes: file.data.length },
      valid: true,
    }
  } catch (error) {
    return {
      key: itemKey('mcp-server', subpath),
      kind: 'mcp-server',
      name: fallbackName,
      version: null,
      description: null,
      subpath,
      isFile,
      valid: false,
      problem: (error as Error).message,
    }
  }
}

function inspectWorkflowBuffer(
  data: Buffer,
  subpath: string,
  fallbackName: string,
  linkFound: string | null,
  isFile: boolean,
): MarketInspectItem {
  if (linkFound !== null) {
    return {
      key: itemKey('workflow', subpath),
      kind: 'workflow',
      name: fallbackName,
      version: null,
      description: null,
      subpath,
      isFile,
      valid: false,
      problem: `Symlinks are not allowed (${linkFound})`,
    }
  }
  const source = utf8(data)
  if (source === null) {
    return {
      key: itemKey('workflow', subpath),
      kind: 'workflow',
      name: fallbackName,
      version: null,
      description: null,
      subpath,
      isFile,
      valid: false,
      problem: 'Workflow file is not valid UTF-8',
    }
  }
  const parsed = parseWorkflow(source)
  if (!parsed.workflow) {
    const first = parsed.problems[0]
    return {
      key: itemKey('workflow', subpath),
      kind: 'workflow',
      name: fallbackName,
      version: null,
      description: null,
      subpath,
      isFile,
      valid: false,
      problem: first
        ? `${first.at ? `${first.at}: ` : ''}${problemText(first)}`
        : 'Invalid workflow',
    }
  }
  const wf = parsed.workflow
  const waits = wf.steps.filter((step) => step.by === 'you' || step.youReview).length
  return {
    key: itemKey('workflow', subpath),
    kind: 'workflow',
    name: wf.name,
    slug: toHandle(wf.name),
    version: null,
    description: wf.description.trim() || null,
    subpath,
    isFile,
    summary: {
      steps: wf.steps.length,
      waits,
      fileCount: 1,
      bytes: data.length,
    },
    valid: true,
  }
}

/**
 * Discovers all Kettu extension candidates inside an already-unpacked GitHub tarball rooted at
 * `source.path` (or `source.blobFile`). `publishing` adds what can be published but not installed
 * from GitHub: Claude Code and Codex plugins, avatar packs and MCP bundles.
 */
export function discoverTarballItems(
  tarball: Tarball,
  source: ParsedGithubInput,
  appVersion: string,
  { publishing = false }: { publishing?: boolean } = {},
): MarketInspectItem[] {
  const items: MarketInspectItem[] = []
  const commit = tarball.commit

  // Direct `/blob/<ref>/<file>` link to a manifest or standalone file.
  if (source.blobFile) {
    const blob = tarball.files.find((file) => file.path === source.blobFile)
    if (blob) {
      const base = path.posix.basename(blob.path)
      const lower = base.toLowerCase()
      const parent = path.posix.dirname(blob.path)
      const folder = parent === '.' ? '' : parent
      const fallback = folder.split('/').pop() || source.repo
      if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
        const item = inspectWorkflowBuffer(
          blob.data,
          blob.path,
          base.replace(/\.(?:yaml|yml)$/i, ''),
          tarball.links.includes(blob.path) ? blob.path : null,
          true,
        )
        item.githubUrl = githubBlobUrl(source, commit, blob.path)
        return [item]
      }
      if (
        lower.endsWith('.json') &&
        base !== 'theme.json' &&
        base !== MANIFEST_FILE &&
        base !== 'server.json'
      ) {
        const item = inspectThemeFiles(
          [{ path: 'theme.json', data: blob.data }],
          blob.path,
          base.replace(/\.json$/i, ''),
          tarball.links.includes(blob.path) ? blob.path : null,
          true,
        )
        item.githubUrl = githubBlobUrl(source, commit, blob.path)
        return [item]
      }
      // Otherwise fall through to inspect `folder` (which `parseGithubInput` already set as `source.path`).
      void fallback
    }
  }

  const rootDir = source.path
  const rootPrefix = rootDir === '' ? '' : `${rootDir}/`

  // Build shallow directory index under rootDir.
  const dirFiles = new Map<string, TarFile[]>()
  const dirSubdirs = new Map<string, Set<string>>()
  const ensureDir = (dir: string) => {
    if (!dirFiles.has(dir)) dirFiles.set(dir, [])
    if (!dirSubdirs.has(dir)) dirSubdirs.set(dir, new Set())
  }
  ensureDir(rootDir)

  for (const file of tarball.files) {
    if (rootPrefix !== '' && !file.path.startsWith(rootPrefix)) continue
    const rel = rootPrefix === '' ? file.path : file.path.slice(rootPrefix.length)
    const parts = rel.split('/')
    if (parts.slice(0, -1).some((seg) => IGNORED_DIRS.has(seg))) continue
    const fileDir = parts.length === 1 ? rootDir : `${rootPrefix}${parts.slice(0, -1).join('/')}`
    ensureDir(fileDir)
    dirFiles.get(fileDir)!.push(file)

    let cur = rootDir
    for (let i = 0; i < parts.length - 1; i++) {
      const next = cur === '' ? parts[i]! : `${cur}/${parts[i]!}`
      ensureDir(cur)
      ensureDir(next)
      dirSubdirs.get(cur)!.add(next)
      cur = next
    }
  }

  // BFS scan so packages do not double-report their internal skills/themes/workflows.
  const queue: { dir: string; depth: number }[] = [{ dir: rootDir, depth: 0 }]
  while (queue.length > 0 && items.length < MAX_DISCOVER_ITEMS) {
    const { dir, depth } = queue.shift()!
    const direct = dirFiles.get(dir) ?? []
    const byBase = new Map<string, TarFile>()
    for (const file of direct) {
      byBase.set(path.posix.basename(file.path), file)
    }
    const fallbackName = dir.split('/').pop() || source.repo
    const linkFound = dirHasTarballLink(tarball, dir)

    if (byBase.has(MANIFEST_FILE)) {
      const files = filesUnderDir(tarball, dir)
      const item = inspectPluginFiles(files, dir, appVersion, fallbackName, linkFound)
      item.githubUrl = githubOriginUrl(source, dir)
      items.push(item)
      continue
    }
    if (publishing) {
      const harness = inspectHarnessPlugin(tarball, dir, fallbackName, linkFound)
      if (harness) {
        items.push(harness)
        continue
      }
    }
    if (byBase.has('theme.json')) {
      const files = filterThemePackageFiles(filesUnderDir(tarball, dir))
      const item = inspectThemeFiles(files, dir, fallbackName, linkFound, false)
      item.githubUrl = githubOriginUrl(source, dir)
      items.push(item)
      continue
    }
    if (byBase.has(SKILL_FILE)) {
      const files = filesUnderDir(tarball, dir)
      const item = named(inspectSkillFiles(files, dir, fallbackName, linkFound))
      item.githubUrl = githubOriginUrl(source, dir)
      items.push(item)
      continue
    }
    if (byBase.has('server.json')) {
      const item = inspectServerFile(byBase.get('server.json')!, dir, fallbackName, linkFound)
      item.githubUrl = githubOriginUrl(source, dir)
      items.push(item)
      continue
    }
    if (byBase.has('workflow.yaml')) {
      const wfFile = byBase.get('workflow.yaml')!
      const item = inspectWorkflowBuffer(wfFile.data, dir, fallbackName, linkFound, false)
      item.githubUrl = githubBlobUrl(source, commit, wfFile.path)
      items.push(item)
      continue
    }

    if (publishing && byBase.has(AVATAR_PACK_MANIFEST)) {
      items.push(inspectAvatarPackFiles(filesUnderDir(tarball, dir), dir, fallbackName, linkFound))
      continue
    }
    if (publishing && byBase.has(CARD_MANIFEST)) {
      items.push(inspectCardFiles(filesUnderDir(tarball, dir), dir, fallbackName, linkFound))
      continue
    }

    // Standalone workflow YAML files or single-file Format 1 theme JSONs in a collection folder.
    const sortedDirect = [...direct].sort((a, b) => a.path.localeCompare(b.path))
    for (const file of sortedDirect) {
      if (items.length >= MAX_DISCOVER_ITEMS) break
      const base = path.posix.basename(file.path)
      const lower = base.toLowerCase()
      if (
        (lower.endsWith('.yaml') || lower.endsWith('.yml')) &&
        file.data.length <= WORKFLOW_FILE_BYTES
      ) {
        const candidate = inspectWorkflowBuffer(
          file.data,
          file.path,
          base.replace(/\.(?:yaml|yml)$/i, ''),
          tarball.links.includes(file.path) ? file.path : null,
          true,
        )
        // Only surface standalone YAML files that genuinely parse as a Kettu workflow.
        if (candidate.valid) {
          candidate.githubUrl = githubBlobUrl(source, commit, file.path)
          items.push(candidate)
        }
      } else if (
        lower.endsWith('.json') &&
        !NON_THEME_JSON.has(lower) &&
        file.data.length <= MANIFEST_SNIFF_BYTES
      ) {
        const candidate = inspectThemeFiles(
          [{ path: 'theme.json', data: file.data }],
          file.path,
          base.replace(/\.json$/i, ''),
          tarball.links.includes(file.path) ? file.path : null,
          true,
        )
        if (candidate.valid) {
          candidate.githubUrl = githubBlobUrl(source, commit, file.path)
          items.push(candidate)
        }
      } else if (publishing && lower.endsWith('.mcpb')) {
        items.push(bundleItem(file.path, base, file.data.length))
      }
    }

    if (depth < MAX_DISCOVER_DEPTH) {
      const subdirs = [...(dirSubdirs.get(dir) ?? [])].sort()
      for (const sub of subdirs) {
        // Its plugin.json is the harness plugin's own, not a Kettu plugin's.
        if (publishing && HARNESS_DIRS.has(path.posix.basename(sub))) continue
        queue.push({ dir: sub, depth: depth + 1 })
      }
    }
  }

  items.sort((a, b) => a.subpath.localeCompare(b.subpath) || a.kind.localeCompare(b.kind))
  return items
}

const HARNESS_DIRS = new Set(HARNESS_MANIFESTS.map(({ file }) => file.split('/')[0]!))
const HARNESS_MARKETPLACE = '.claude-plugin/marketplace.json'

/** A Claude Code or Codex plugin's folder, which converts into a Kettu plugin when published. */
function inspectHarnessPlugin(
  tarball: Tarball,
  dir: string,
  fallbackName: string,
  linkFound: string | null,
): MarketInspectItem | null {
  const files = filesUnderDir(tarball, dir)
  const manifest = HARNESS_MANIFESTS.map(({ file }) => files.find((each) => each.path === file))
    .filter((file) => file !== undefined)
    .at(0)
  if (!manifest) return null
  const raw = jsonRecord(manifest.data)
  const name = cleanText(raw?.name)
  const problem = linkFound
    ? `Symlinks are not allowed (${linkFound})`
    : name
      ? null
      : `${manifest.path} needs a name`
  return {
    key: itemKey('agent-plugin', dir),
    kind: 'agent-plugin',
    name: cleanText(raw?.displayName) ?? (name ? displayTitle(name) : fallbackName),
    slug: toHandle(name ?? fallbackName),
    version: cleanText(raw?.version),
    description: cleanText(raw?.description),
    subpath: dir,
    summary: {
      fileCount: files.length,
      bytes: files.reduce((sum, file) => sum + file.data.length, 0),
    },
    valid: problem === null,
    ...(problem === null ? {} : { problem }),
  }
}

function jsonRecord(data: Buffer): Record<string, unknown> | null {
  try {
    const value = JSON.parse(data.toString('utf8').replace(/^\uFEFF/, '')) as unknown
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/** An MCP bundle before its own manifest is read. */
function bundleItem(subpath: string, base: string, bytes: number): MarketInspectItem {
  return {
    key: itemKey('mcp-server', subpath),
    kind: 'mcp-server',
    name: base,
    version: null,
    description: null,
    subpath,
    isFile: true,
    summary: { fileCount: 1, bytes },
    valid: false,
  }
}

async function inspectBundle(
  data: Buffer,
  subpath: string,
  base: string,
): Promise<MarketInspectItem> {
  const item = bundleItem(subpath, base, data.length)
  if (data.length > PUBLISH_LIMITS.bytes) {
    return { ...item, problem: 'MCP bundle exceeds size limit.' }
  }
  try {
    const files = await readSafeZipFiles(data, {
      maxBytes: PUBLISH_LIMITS.bytes,
      maxFiles: PUBLISH_LIMITS.files,
    })
    const manifest = files.find((file) => file.path === 'manifest.json')
    if (!manifest) throw new Error('Missing manifest.json inside .mcpb archive.')
    const raw = JSON.parse(manifest.data.toString('utf8')) as unknown
    if (!isRecord(raw)) throw new Error('Invalid manifest.json.')
    const name = cleanText(raw.display_name) ?? cleanText(raw.name) ?? base
    return {
      ...item,
      name,
      slug: toHandle(cleanText(raw.name) ?? name),
      version: cleanText(raw.version),
      description: cleanText(raw.description),
      valid: true,
    }
  } catch (error) {
    return { ...item, problem: (error as Error).message }
  }
}

/**
 * The folders `.claude-plugin/marketplace.json` lists, as paths in the repository; null without
 * the file or when it lists none here. A plugin it takes from another repository is left out,
 * since only this download is read.
 */
function marketplaceFolders(tarball: Tarball, root: string): string[] | null {
  const at = root === '' ? HARNESS_MARKETPLACE : `${root}/${HARNESS_MARKETPLACE}`
  const file = tarball.files.find((each) => each.path === at)
  const raw = file && file.data.length <= MANIFEST_SNIFF_BYTES ? jsonRecord(file.data) : null
  if (!raw || !Array.isArray(raw.plugins)) return null
  const metadata = isRecord(raw.metadata) ? raw.metadata : {}
  const base = cleanText(metadata.pluginRoot) ?? ''
  const folders = new Set<string>()
  for (const plugin of raw.plugins as unknown[]) {
    const source = isRecord(plugin) ? cleanText(plugin.source) : null
    if (source === null) continue
    const inside = path.posix
      .normalize(source.startsWith('.') ? source : `${base}/${source}`)
      .replace(/^\.?\/|\/+$/g, '')
    const folder = inside === '.' ? '' : inside
    if (folder !== '' && !safePackagePath(folder)) continue
    const full = [root, folder].filter(Boolean).join('/')
    if (full === '' || tarball.files.some((each) => each.path.startsWith(`${full}/`))) {
      folders.add(full)
    }
  }
  return folders.size > 0 ? [...folders] : null
}

/**
 * What of a repository can be published: the folders its `.claude-plugin/marketplace.json` lists,
 * else every folder with a manifest, at most 50 of them and four levels down.
 */
export async function discoverPublishItems(
  tarball: Tarball,
  source: ParsedGithubInput,
  appVersion: string,
): Promise<MarketInspectItem[]> {
  const walk = (folder: string) =>
    discoverTarballItems(tarball, { ...source, path: folder }, appVersion, { publishing: true })
  const listed = source.blobFile === null ? marketplaceFolders(tarball, source.path) : null
  const found = new Map((listed ?? []).flatMap(walk).map((item) => [item.key, item]))
  const items = found.size > 0 ? [...found.values()] : walk(source.path)
  return Promise.all(
    items.slice(0, MAX_DISCOVER_ITEMS).map((item) => {
      const file = item.subpath.toLowerCase().endsWith('.mcpb')
        ? tarball.files.find((each) => each.path === item.subpath)
        : undefined
      return file ? inspectBundle(file.data, file.path, item.name) : item
    }),
  )
}

/** Where an address's archive is; a release's tag is named as one, never taken for a branch. */
export function archiveUrl(source: ParsedGithubInput): string {
  return tarballUrl(source.tag === null ? source : { ...source, ref: `refs/tags/${source.tag}` })
}

/** Downloads and inspects a public GitHub repository, branch, tag, or subpath. */
export async function inspectGithubRepo(
  url: string,
  appVersion: string,
  fetcher: typeof fetch = hostFetch,
): Promise<{ result: MarketInspectGithubResult; source: ParsedGithubInput; tarball: Tarball }> {
  const source = parseGithubInput(url)
  if (!source) {
    throw new HostError('invalid_params', 'Enter a valid GitHub repository URL or owner/repo.')
  }
  const gz = await downloadTarball(archiveUrl(source), INSPECT_TAR_LIMITS, fetcher)
  const tarball = await readTarball(gz, INSPECT_TAR_LIMITS)
  // An address with a slash in its ref does not read back, so such a tag gives way to its commit.
  const named = source.tag?.includes('/') ? { ...source, ref: tarball.commit } : source
  const items = discoverTarballItems(tarball, named, appVersion)
  return {
    source,
    tarball,
    result: {
      owner: source.owner,
      repo: source.repo,
      ref: source.ref,
      commit: tarball.commit,
      rootPath: source.path,
      canonicalUrl: source.canonicalUrl,
      items,
    },
  }
}

/**
 * As `inspectGithubRepo` for what a user adds, where a repository whose archive is over the limit is
 * read by its file tree instead, for the skills in it; one that holds none stays refused.
 */
export async function inspectGithubToAdd(
  url: string,
  appVersion: string,
  fetcher: typeof fetch = hostFetch,
): Promise<MarketInspectGithubResult> {
  try {
    return (await inspectGithubRepo(url, appVersion, fetcher)).result
  } catch (error) {
    const source = parseGithubInput(url)
    if (!source || !archiveTooLarge(error)) throw error
    const commit = await commitAt(source, source.ref ?? DEFAULT_GITHUB_REF, fetcher)
    const items = await treeSkillItems(source, commit, fetcher)
    if (items.length === 0) throw error
    return {
      owner: source.owner,
      repo: source.repo,
      ref: source.ref,
      commit,
      rootPath: source.path,
      canonicalUrl: source.canonicalUrl,
      items,
    }
  }
}

/** The skills under a source's folder, found where `discoverTarballItems` looks for them. */
async function treeSkillItems(
  source: ParsedGithubInput,
  commit: string,
  fetcher: typeof fetch,
): Promise<MarketInspectItem[]> {
  const tree = await treeAt(source, commit, fetcher)
  const below = (dir: string) =>
    (source.path === '' ? dir : dir.slice(source.path.length + 1)).split('/').filter(Boolean)
  const all = skillDirs(tree, source.path).filter(
    (dir) =>
      below(dir).length <= MAX_DISCOVER_DEPTH && !below(dir).some((part) => IGNORED_DIRS.has(part)),
  )
  // A SKILL.md inside another skill's folder is one of its files.
  const dirs = all
    .filter((dir) => !all.some((outer) => dir !== outer && within(outer, dir)))
    .sort((a, b) => below(a).length - below(b).length)
    .slice(0, MAX_DISCOVER_ITEMS)
  const main = (dir: string) =>
    tree.files.find((file) => file.path === (dir === '' ? SKILL_FILE : `${dir}/${SKILL_FILE}`))!
  const read = await filesAt(source, commit, dirs.map(main), fetcher)
  const items = dirs.map((dir): MarketInspectItem => {
    const files = tree.files.filter((file) => within(dir, file.path))
    const link = tree.links.find((file) => within(dir, file)) ?? null
    const unsafe = tree.unsafe.find((file) => within(dir, file))
    const text = { path: SKILL_FILE, data: read.get(main(dir).sha)! }
    const item = named(inspectSkillFiles([text], dir, dir.split('/').pop() || source.repo, link))
    return {
      ...item,
      summary: {
        ...item.summary,
        script: files.some((file) => isProgramFile(file.path)),
        fileCount: files.length,
        bytes: files.reduce((sum, file) => sum + file.size, 0),
      },
      githubUrl: githubOriginUrl(source, dir),
      ...(unsafe !== undefined && { valid: false, problem: `Unsafe path (${unsafe})` }),
    }
  })
  return items.sort((a, b) => a.subpath.localeCompare(b.subpath))
}

const within = (folder: string, file: string): boolean =>
  folder === '' || file.startsWith(`${folder}/`)

/**
 * Fetches and validates a theme package (folder with `theme.json` + optional `theme.css`/`assets/`)
 * or single-file `.json` theme from a GitHub URL, rejecting symlinks, unsafe paths, and oversized
 * payloads before returning files for `ThemeStore.installGithub`.
 */
export async function extractGithubThemeFiles(
  url: string,
  fetcher: typeof fetch = hostFetch,
): Promise<{ files: HostThemeInstallFile[]; github: ThemeGithubSource }> {
  const source = parseGithubInput(url)
  if (!source) {
    throw new HostError('invalid_params', 'Enter a valid GitHub repository URL or owner/repo.')
  }
  const gz = await downloadTarball(archiveUrl(source), INSPECT_TAR_LIMITS, fetcher)
  const tarball = await readTarball(gz, INSPECT_TAR_LIMITS)

  let rawFiles: { path: string; data: Buffer }[]
  let resolvedSubpath: string
  let resolvedUrl: string

  const isSingleJsonBlob =
    source.blobFile !== null &&
    source.blobFile.toLowerCase().endsWith('.json') &&
    path.posix.basename(source.blobFile) !== 'theme.json'

  if (isSingleJsonBlob && source.blobFile) {
    if (tarball.links.includes(source.blobFile)) {
      throw new HostError('invalid_params', `Symlinks are not allowed (${source.blobFile}).`)
    }
    const found = tarball.files.find((file) => file.path === source.blobFile)
    if (!found) {
      throw new HostError('not_found', `Theme file not found in repository: ${source.blobFile}`)
    }
    if (found.data.length > THEME_PACKAGE_MAX_BYTES) {
      throw new HostError('invalid_params', 'Theme package exceeds the 25 MB limit.')
    }
    rawFiles = [{ path: 'theme.json', data: found.data }]
    resolvedSubpath = source.blobFile
    resolvedUrl = githubBlobUrl(source, tarball.commit, source.blobFile)
  } else {
    let targetFolder = source.path
    const prefix = targetFolder === '' ? '' : `${targetFolder}/`
    const hasDirectManifest = tarball.files.some((file) => file.path === `${prefix}theme.json`)
    if (!hasDirectManifest) {
      const discovered = discoverTarballItems(tarball, source, '0.0.0').filter(
        (item) => item.kind === 'theme' && item.valid,
      )
      if (discovered.length === 1) {
        const only = discovered[0]!
        if (only.isFile) {
          const found = tarball.files.find((file) => file.path === only.subpath)
          if (!found) throw new HostError('not_found', 'No theme.json found in this repository.')
          rawFiles = [{ path: 'theme.json', data: found.data }]
          resolvedSubpath = only.subpath
          resolvedUrl = githubBlobUrl(source, tarball.commit, only.subpath)
        } else {
          targetFolder = only.subpath
          rawFiles = folderFiles(tarball, targetFolder, {
            files: THEME_PACKAGE_MAX_FILES,
            bytes: THEME_PACKAGE_MAX_BYTES,
          }).map((file) => ({ path: file.path, data: file.data }))
          resolvedSubpath = targetFolder
          resolvedUrl = githubOriginUrl(source, targetFolder)
        }
      } else if (discovered.length > 1) {
        throw new HostError(
          'invalid_params',
          `This repository contains ${discovered.length} themes. Select one theme folder.`,
        )
      } else {
        throw new HostError('not_found', 'No valid theme.json found at this GitHub address.')
      }
    } else {
      rawFiles = folderFiles(tarball, targetFolder, {
        files: THEME_PACKAGE_MAX_FILES,
        bytes: THEME_PACKAGE_MAX_BYTES,
      }).map((file) => ({ path: file.path, data: file.data }))
      resolvedSubpath = targetFolder
      resolvedUrl = githubOriginUrl(source, targetFolder)
    }
  }

  // Filter out unrelated repository files (e.g., LICENSE) that `validateThemePackage` rejects, while
  // keeping the theme's own files and its listing text intact for strict validation.
  const themeRelevant = filterThemePackageFiles(rawFiles)
  const checked = validateThemePackage(themeRelevant)
  if (!checked.ok) {
    throw new HostError(
      'invalid_params',
      `Theme validation failed: ${formatThemeFileError(checked.error)}`,
    )
  }

  const github: ThemeGithubSource = {
    url: resolvedUrl,
    repo: `${source.owner}/${source.repo}`,
    ...(source.ref ? { ref: source.ref } : {}),
    ...(resolvedSubpath ? { subpath: resolvedSubpath } : {}),
    ...(tarball.commit ? { commit: tarball.commit } : {}),
  }

  return {
    files: checked.pkg.files.map((file) => ({
      path: file.path,
      dataBase64: Buffer.from(file.data).toString('base64'),
    })),
    github,
  }
}

interface RawZipEntry {
  unsafeOriginalName?: string
  _data?: { uncompressedSize?: number; crc32?: number }
}

const ZIP_TYPE_BITS = 0o170000
const ZIP_REGULAR = 0o100000
const ZIP_DIRECTORY = 0o040000

/** Inflates one JSZip entry while streaming, aborting as soon as output exceeds `budget` bytes. */
export function inflateZipEntry(
  entry: JSZip.JSZipObject,
  budget: number,
  errors: { tooLarge: () => Error; invalid: () => Error },
): Promise<Buffer> {
  if (budget < 0) return Promise.reject(errors.tooLarge())
  const expectedCrc = (entry as unknown as RawZipEntry)._data?.crc32
  const chunks: Buffer[] = []
  let size = 0
  let crc = 0
  return new Promise<Buffer>((resolve, reject) => {
    let stream: Readable
    try {
      stream = entry.nodeStream('nodebuffer') as unknown as Readable
    } catch {
      reject(errors.invalid())
      return
    }
    let settled = false
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      chunks.length = 0
      stream.pause()
      stream.destroy()
      reject(error)
    }
    stream.on('data', (raw: Buffer | Uint8Array) => {
      if (settled) return
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      size += chunk.byteLength
      if (size > budget) {
        // JSZip stops feeding its inflater once the output stream is paused and destroyed.
        fail(errors.tooLarge())
        return
      }
      crc = crc32(chunk, crc)
      chunks.push(chunk)
    })
    stream.on('error', () => fail(errors.invalid()))
    stream.on('end', () => {
      if (settled) return
      settled = true
      if (typeof expectedCrc === 'number' && expectedCrc >>> 0 !== crc >>> 0) {
        chunks.length = 0
        reject(errors.invalid())
        return
      }
      resolve(Buffer.concat(chunks, size))
    })
  })
}

/** Safely unpacks a `.zip` buffer in memory, rejecting symlinks, path traversal, and zip bombs. */
export async function readSafeZipFiles(
  data: Buffer,
  limits: { maxBytes: number; maxFiles: number } = {
    maxBytes: THEME_PACKAGE_MAX_BYTES,
    maxFiles: THEME_PACKAGE_MAX_FILES,
  },
): Promise<UnpackedFile[]> {
  if (data.byteLength > limits.maxBytes) {
    throw new HostError(
      'invalid_params',
      `Archive exceeds the ${Math.round(limits.maxBytes / (1024 * 1024))} MB limit.`,
    )
  }
  let zip: JSZip
  try {
    // Skip eager CRC verification so JSZip does not inflate entries before limits are checked.
    const { default: JSZip } = await import('jszip')
    zip = await JSZip.loadAsync(data, { checkCRC32: false })
  } catch {
    throw new HostError('invalid_params', 'Not a valid .zip archive.')
  }

  const rawEntries: { path: string; entry: JSZip.JSZipObject }[] = []
  let declaredBytes = 0
  for (const entry of Object.values(zip.files)) {
    const rawMeta = entry as unknown as RawZipEntry
    const rawName = rawMeta.unsafeOriginalName ?? entry.name
    const posixName = entry.dir ? rawName.replace(/\/+$/, '') : rawName
    if (!posixName) continue
    if (posixName.startsWith('__MACOSX/') || posixName === '__MACOSX') continue
    if (path.posix.basename(posixName) === '.DS_Store') continue

    // Reject symlinks and any special Unix mode bits (`S_IFLNK`, sockets, devices, FIFOs).
    const unixMode =
      typeof entry.unixPermissions === 'number' ? entry.unixPermissions & ZIP_TYPE_BITS : 0
    if (unixMode !== 0 && unixMode !== ZIP_REGULAR && unixMode !== ZIP_DIRECTORY) {
      throw new HostError(
        'invalid_params',
        `Archive contains a symlink or special entry (${rawName}).`,
      )
    }
    if (!safePackagePath(posixName)) {
      throw new HostError('invalid_params', `Archive contains an unsafe path (${rawName}).`)
    }
    if (entry.dir) continue

    const declared = rawMeta._data?.uncompressedSize
    if (typeof declared === 'number') {
      if (!Number.isFinite(declared) || declared < 0) {
        throw new HostError('invalid_params', 'Not a valid .zip archive.')
      }
      declaredBytes += declared
      if (declaredBytes > limits.maxBytes) {
        throw new HostError(
          'invalid_params',
          `Unpacked archive exceeds the ${Math.round(limits.maxBytes / (1024 * 1024))} MB limit.`,
        )
      }
    }
    rawEntries.push({ path: posixName, entry })
    if (rawEntries.length > limits.maxFiles) {
      throw new HostError('invalid_params', `Archive contains more than ${limits.maxFiles} files.`)
    }
  }

  // Strip a single common top-level wrapper folder when every file lives under it.
  let stripPrefix = ''
  if (rawEntries.length > 0) {
    const firstSegments = rawEntries.map((item) => item.path.split('/'))
    const common = firstSegments[0]![0]!
    if (firstSegments.every((parts) => parts.length >= 2 && parts[0] === common)) {
      stripPrefix = `${common}/`
    }
  }

  const tooLargeError = (): HostError =>
    new HostError(
      'invalid_params',
      `Unpacked archive exceeds the ${Math.round(limits.maxBytes / (1024 * 1024))} MB limit.`,
    )
  const invalidZipError = (): HostError =>
    new HostError('invalid_params', 'Not a valid .zip archive.')

  let totalBytes = 0
  const files: UnpackedFile[] = []
  for (const item of rawEntries) {
    const rel = stripPrefix ? item.path.slice(stripPrefix.length) : item.path
    if (!safePackagePath(rel)) {
      throw new HostError('invalid_params', `Archive contains an unsafe path (${item.path}).`)
    }
    const content = await inflateZipEntry(item.entry, limits.maxBytes - totalBytes, {
      tooLarge: tooLargeError,
      invalid: invalidZipError,
    })
    totalBytes += content.byteLength
    const mode = item.entry.unixPermissions
    const runs = typeof mode === 'number' && (mode & 0o111) !== 0
    files.push({ path: rel, data: content, ...(runs ? { runs } : {}) })
  }
  return files
}

async function readLocalDirFiles(
  rootDir: string,
  limits: { maxFiles: number; maxBytes: number },
): Promise<{ files: PackageFile[]; linkFound: string | null }> {
  const files: PackageFile[] = []
  let bytes = 0
  let linkFound: string | null = null

  const visit = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (isIgnoredSkillEntry(entry)) continue
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        if (linkFound === null) linkFound = rel
        continue
      }
      if (entry.isDirectory()) {
        await visit(full, rel)
        continue
      }
      if (!entry.isFile()) continue
      const stat = await lstat(full)
      if (files.length + 1 > limits.maxFiles || bytes + stat.size > limits.maxBytes) continue
      bytes += stat.size
      files.push({ path: rel, data: await readFile(full), mode: 0o644 })
    }
  }
  await visit(rootDir, '')
  return { files, linkFound }
}

async function fileExists(target: string): Promise<boolean> {
  try {
    return (await lstat(target)).isFile()
  } catch {
    return false
  }
}

async function inspectSingleLocalPackageDir(
  dir: string,
  subpath: string,
  appVersion: string,
): Promise<MarketInspectItem | null> {
  const at = (name: string) => path.join(dir, name)
  const [hasPlugin, hasTheme, hasSkill, hasServer, hasWorkflow, hasAvatarPack, hasCard] =
    await Promise.all([
      fileExists(at(MANIFEST_FILE)),
      fileExists(at('theme.json')),
      fileExists(at(SKILL_FILE)),
      fileExists(at('server.json')),
      fileExists(at('workflow.yaml')),
      fileExists(at(AVATAR_PACK_MANIFEST)),
      fileExists(at(CARD_MANIFEST)),
    ])
  const fallbackName = path.basename(dir)

  if (hasPlugin) {
    const { files, linkFound } = await readLocalDirFiles(dir, {
      maxFiles: PUBLISH_LIMITS.files,
      maxBytes: PUBLISH_LIMITS.bytes,
    })
    const item = inspectPluginFiles(files, subpath, appVersion, fallbackName, linkFound)
    item.localPath = dir
    return item
  }
  if (hasTheme) {
    const { files, linkFound } = await readLocalDirFiles(dir, {
      maxFiles: THEME_PACKAGE_MAX_FILES,
      maxBytes: THEME_PACKAGE_MAX_BYTES,
    })
    const item = inspectThemeFiles(files, subpath, fallbackName, linkFound, false)
    item.localPath = dir
    return item
  }
  if (hasSkill) {
    const { files, linkFound } = await readLocalDirFiles(dir, {
      maxFiles: PUBLISH_LIMITS.files,
      maxBytes: PUBLISH_LIMITS.bytes,
    })
    const item = inspectSkillFiles(files, subpath, fallbackName, linkFound)
    item.localPath = dir
    return item
  }
  if (hasServer) {
    const serverPath = at('server.json')
    const stat = await lstat(serverPath)
    if (stat.size > SERVER_JSON_MAX_BYTES) {
      return {
        key: itemKey('mcp-server', subpath),
        kind: 'mcp-server',
        name: fallbackName,
        version: null,
        description: null,
        subpath,
        localPath: dir,
        isFile: false,
        valid: false,
        problem: 'server.json exceeds size limit.',
      }
    }
    const data = await readFile(serverPath)
    const item = inspectServerFile({ path: 'server.json', data }, subpath, fallbackName, null)
    item.localPath = dir
    return item
  }
  if (hasWorkflow) {
    const data = await readFile(at('workflow.yaml'))
    const item = inspectWorkflowBuffer(data, subpath, fallbackName, null, false)
    item.localPath = at('workflow.yaml')
    if (item.valid) item.workflowText = data.toString('utf8')
    return item
  }
  if (hasAvatarPack) {
    const { files, linkFound } = await readLocalDirFiles(dir, {
      maxFiles: AVATAR_PACK_MAX_FILES,
      maxBytes: AVATAR_PACK_MAX_BYTES,
    })
    const item = inspectAvatarPackFiles(files, subpath, fallbackName, linkFound)
    item.localPath = dir
    return item
  }
  if (hasCard) {
    const { files, linkFound } = await readLocalDirFiles(dir, {
      maxFiles: CARD_LIMITS.files,
      maxBytes: CARD_LIMITS.bytes,
    })
    const item = inspectCardFiles(files, subpath, fallbackName, linkFound)
    item.localPath = dir
    return item
  }
  return null
}

/** The skills in the folders of an unpacked archive, as deep as in a local folder. */
function zipSkillItems(files: readonly { path: string; data: Buffer }[]): MarketInspectItem[] {
  const all = skillDirs({ files }, '').filter((dir) => {
    const parts = dir.split('/')
    return parts.length <= MAX_LOCAL_DEPTH && !parts.some((part) => IGNORED_DIRS.has(part))
  })
  return all
    .filter((dir) => !all.some((outer) => dir !== outer && within(outer, dir)))
    .slice(0, MAX_DISCOVER_ITEMS)
    .map((dir) => {
      const own = files
        .filter((file) => within(dir, file.path))
        .map((file) => ({ ...file, path: file.path.slice(dir.length + 1) }))
      return inspectSkillFiles(own, dir, path.posix.basename(dir), null)
    })
}

/** The `server.json` files in folders of an unpacked archive, as deep as in a local folder. */
function zipServerItems(
  files: readonly { path: string; data: Buffer }[],
  archivePath: string,
): MarketInspectItem[] {
  const pluginRoots = files.flatMap(({ path: file }) => {
    const parts = file.split('/')
    return parts.pop() === MANIFEST_FILE ? [parts.join('/')] : []
  })
  const entries = files.flatMap((file) => {
    const parts = file.path.split('/')
    if (parts.pop() !== 'server.json') return []
    if (parts.length === 0 || parts.length > MAX_LOCAL_DEPTH) return []
    if (parts.some((part) => part.startsWith('.') || IGNORED_DIRS.has(part))) return []
    const dir = parts.join('/')
    if (pluginRoots.some((root) => root !== '' && within(root, dir))) return []
    return [{ dir, file }]
  })
  const dirs = entries.map((entry) => entry.dir)
  return entries
    .filter(({ dir }) => !dirs.some((outer) => dir !== outer && within(outer, dir)))
    .slice(0, MAX_DISCOVER_ITEMS)
    .map(({ dir, file }) => {
      const item = inspectServerFile(file, dir, path.posix.basename(dir), null, true)
      item.localPath = archivePath
      return item
    })
}

/**
 * Says why the plugins in the folders of an archive cannot be added: a plugin's .zip holds one,
 * with its plugin.json at the top or in the one folder there.
 */
function nestedPluginsItem(
  files: readonly { path: string }[],
  name: string,
): MarketInspectItem | null {
  const all = files.flatMap(({ path: file }) => {
    const parts = file.split('/')
    if (parts.length > MAX_LOCAL_DEPTH + 1 || parts.pop() !== MANIFEST_FILE) return []
    // The manifests of other apps' plugins are in folders such as `.claude-plugin`.
    if (parts.some((part) => part.startsWith('.') || IGNORED_DIRS.has(part))) return []
    return [parts.join('/')]
  })
  const folders = all.filter((dir) => !all.some((outer) => dir !== outer && within(outer, dir)))
  if (folders.length === 0) return null
  return {
    key: itemKey('agent-plugin', ''),
    kind: 'agent-plugin',
    name,
    version: null,
    description: null,
    subpath: '',
    isFile: true,
    valid: false,
    problem:
      folders.length === 1
        ? t('plugins.zipNested', { folder: folders[0] })
        : t('plugins.zipSeveral', {
            total: folders.length,
            folders: folders.slice(0, MAX_NAMED_FOLDERS).join(', '),
          }),
  }
}

/** Points an archive's valid items at the copy `keep` makes of the files they were read from. */
async function keepZipItems(
  archive: string,
  name: string,
  files: readonly UnpackedFile[],
  items: MarketInspectItem[],
  keep: KeepArchive | undefined,
): Promise<MarketInspectItem[]> {
  for (const item of items) item.localPath = archive
  const valid = items.filter((item) => item.valid)
  if (!keep || valid.length === 0) return items
  const skills = valid.map((item) => item.subpath)
  const dir = await keep({ archive, name, files, skills })
  for (const item of valid) {
    const parts = item.subpath.split('/').filter(Boolean)
    item.localPath = path.join(dir, ...parts)
    item.unpackedFrom = path.join(archive, ...parts)
  }
  return items
}

async function inspectLocalFile(
  targetPath: string,
  appVersion: string,
  keep?: KeepArchive,
): Promise<{ items: MarketInspectItem[]; problem?: string }> {
  const base = path.basename(targetPath)
  const lower = base.toLowerCase()
  const stat = await lstat(targetPath)

  if (lower.endsWith('.mcpb')) {
    if (stat.size > PUBLISH_LIMITS.bytes) {
      return {
        items: [
          {
            key: itemKey('mcp-server', ''),
            kind: 'mcp-server',
            name: base,
            version: null,
            description: null,
            subpath: '',
            localPath: targetPath,
            isFile: true,
            valid: false,
            problem: 'MCP bundle exceeds size limit.',
          },
        ],
      }
    }
    return {
      items: [
        { ...(await inspectBundle(await readFile(targetPath), '', base)), localPath: targetPath },
      ],
    }
  }

  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
    if (stat.size > WORKFLOW_FILE_BYTES) {
      return {
        items: [
          {
            key: itemKey('workflow', ''),
            kind: 'workflow',
            name: base,
            version: null,
            description: null,
            subpath: '',
            localPath: targetPath,
            isFile: true,
            valid: false,
            problem: 'Workflow file exceeds size limit.',
          },
        ],
      }
    }
    const wfBytes = await readFile(targetPath)
    const item = inspectWorkflowBuffer(
      wfBytes,
      '',
      base.replace(/\.(?:yaml|yml)$/i, ''),
      null,
      true,
    )
    item.localPath = targetPath
    if (item.valid) item.workflowText = wfBytes.toString('utf8')
    return { items: [item] }
  }

  if (lower.endsWith('.json')) {
    if (stat.size > THEME_PACKAGE_MAX_BYTES) {
      return {
        items: [
          {
            key: itemKey('theme', ''),
            kind: 'theme',
            name: base,
            version: null,
            description: null,
            subpath: '',
            localPath: targetPath,
            isFile: true,
            valid: false,
            problem: 'File exceeds size limit.',
          },
        ],
      }
    }
    const data = await readFile(targetPath)
    if (lower === 'server.json') {
      const serverItem = inspectServerFile({ path: 'server.json', data }, '', 'server', null, true)
      serverItem.localPath = targetPath
      return { items: [serverItem] }
    }
    const checked = validateThemePackage([{ path: 'theme.json', data }])
    if (!checked.ok) {
      if (checked.error.code === 'not-json') {
        return {
          items: [],
          problem: t('plugins.jsonInvalid', { file: base, line: checked.error.line ?? 1 }),
        }
      }
      if (lower === MANIFEST_FILE) {
        return { items: [], problem: t('plugins.jsonPluginFile', { file: base }) }
      }
      if (checked.error.code === 'not-theme') {
        return { items: [], problem: t('plugins.jsonUnrecognized', { file: base }) }
      }
    }
    const themeItem = inspectThemeFiles(
      [{ path: 'theme.json', data }],
      '',
      base.replace(/\.json$/i, ''),
      null,
      true,
    )
    themeItem.localPath = targetPath
    return { items: [themeItem] }
  }

  if (lower.endsWith('.zip')) {
    if (stat.size > THEME_PACKAGE_MAX_BYTES) {
      throw new HostError(
        'invalid_params',
        `Archive exceeds the ${Math.round(THEME_PACKAGE_MAX_BYTES / (1024 * 1024))} MB limit.`,
      )
    }
    const data = await readFile(targetPath)
    const files = await readSafeZipFiles(data, {
      maxBytes: THEME_PACKAGE_MAX_BYTES,
      maxFiles: THEME_PACKAGE_MAX_FILES,
    })
    const fallback = base.replace(/\.zip$/i, '')
    if (files.some((file) => file.path === 'theme.json')) {
      const item = inspectThemeFiles(files, '', fallback, null, true)
      item.localPath = targetPath
      return { items: [item] }
    }
    if (files.some((file) => file.path === MANIFEST_FILE)) {
      const pkgFiles: PackageFile[] = files.map((file) => ({ ...file, mode: 0o644 }))
      const item = inspectPluginFiles(pkgFiles, '', appVersion, fallback, null, readPublished)
      item.isFile = true
      return { items: await keepZipItems(targetPath, fallback, files, [item], keep) }
    }
    if (files.some((file) => file.path === SKILL_FILE)) {
      const item = inspectSkillFiles(files, '', fallback, null)
      item.isFile = true
      return { items: await keepZipItems(targetPath, fallback, files, [item], keep) }
    }
    if (files.some((file) => file.path === 'workflow.yaml')) {
      const wf = files.find((file) => file.path === 'workflow.yaml')!
      const item = inspectWorkflowBuffer(wf.data, '', fallback, null, true)
      item.localPath = targetPath
      if (item.valid) item.workflowText = wf.data.toString('utf8')
      return { items: [item] }
    }
    if (files.some((file) => file.path === 'server.json')) {
      const srv = files.find((file) => file.path === 'server.json')!
      const item = inspectServerFile(srv, '', fallback, null, true)
      item.localPath = targetPath
      return { items: [item] }
    }
    const nested = nestedPluginsItem(files, fallback)
    const zipServers = zipServerItems(files, targetPath)
    const items = [...(nested ? [nested] : []), ...zipSkillItems(files)]
    const kept = await keepZipItems(targetPath, fallback, files, items, keep)
    const all = [...kept, ...zipServers]
    return { items: all, ...(all.length === 0 ? { problem: t('plugins.zipEmpty') } : {}) }
  }

  return { items: [] }
}

/**
 * Inspects a local file or folder on the host and returns all recognized extension candidates.
 * `keep` is handed the files of an archive with a valid plugin or skills, which are then installed
 * from there.
 */
export async function inspectLocalPath(
  targetPath: string,
  appVersion: string,
  keep?: KeepArchive,
): Promise<MarketInspectLocalResult> {
  let info
  try {
    info = await lstat(targetPath)
  } catch {
    throw new HostError('not_found', `Path not found: ${targetPath}`)
  }
  if (info.isSymbolicLink()) {
    throw new HostError('invalid_params', 'Symlinks are not allowed as package roots.')
  }
  if (info.isFile()) {
    const { items, problem } = await inspectLocalFile(targetPath, appVersion, keep)
    return {
      path: targetPath,
      isFile: true,
      items,
      ...(problem ? { problem } : {}),
    }
  }
  if (!info.isDirectory()) {
    throw new HostError('invalid_params', 'Select a folder or supported extension file.')
  }

  const rootItem = await inspectSingleLocalPackageDir(targetPath, '', appVersion)
  if (rootItem) {
    return { path: targetPath, isFile: false, items: [rootItem] }
  }

  // Multi-package local folder discovery (breadth-first, ignoring symlinks and build dirs).
  const items: MarketInspectItem[] = []
  const queue: { dir: string; rel: string; depth: number }[] = [
    { dir: targetPath, rel: '', depth: 0 },
  ]
  while (queue.length > 0 && items.length < MAX_DISCOVER_ITEMS) {
    const { dir, rel, depth } = queue.shift()!
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (items.length >= MAX_DISCOVER_ITEMS) break
      if (entry.isSymbolicLink()) continue
      if (isIgnoredSkillEntry(entry) || IGNORED_DIRS.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        const found = await inspectSingleLocalPackageDir(full, childRel, appVersion)
        if (found) {
          items.push(found)
          continue
        }
        if (depth + 1 < MAX_LOCAL_DEPTH) {
          queue.push({ dir: full, rel: childRel, depth: depth + 1 })
        }
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase()
        if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
          const stat = await lstat(full).catch(() => null)
          if (stat && stat.size <= WORKFLOW_FILE_BYTES) {
            const wfBytes = await readFile(full)
            const candidate = inspectWorkflowBuffer(
              wfBytes,
              childRel,
              entry.name.replace(/\.(?:yaml|yml)$/i, ''),
              null,
              true,
            )
            if (candidate.valid) {
              candidate.localPath = full
              candidate.workflowText = wfBytes.toString('utf8')
              items.push(candidate)
            }
          }
        } else if (lower.endsWith('.json') && !NON_THEME_JSON.has(lower)) {
          const stat = await lstat(full).catch(() => null)
          if (stat && stat.size <= MANIFEST_SNIFF_BYTES) {
            const candidate = inspectThemeFiles(
              [{ path: 'theme.json', data: await readFile(full) }],
              childRel,
              entry.name.replace(/\.json$/i, ''),
              null,
              true,
            )
            if (candidate.valid) {
              candidate.localPath = full
              items.push(candidate)
            }
          }
        }
      }
    }
  }

  items.sort((a, b) => a.subpath.localeCompare(b.subpath) || a.kind.localeCompare(b.kind))
  return { path: targetPath, isFile: false, items }
}

/**
 * Discovers publishable subpackages inside a multi-package local folder (folders containing a
 * valid manifest or standalone `.json` themes) for `checkFolder` candidate selection.
 */
export async function discoverLocalPublishCandidates(
  rootDir: string,
  appVersion: string,
): Promise<PublishCandidate[]> {
  const inspected = await inspectLocalPath(rootDir, appVersion)
  return inspected.items
    .filter((item) => {
      if (item.subpath === '') return false
      // Publish check handles package folders (including workflow folders with `workflow.yaml`)
      // and single-file `.json` themes, not bare standalone `.yaml` files outside a folder.
      if (item.isFile && item.kind !== 'theme') return false
      return true
    })
    .map((item) => {
      const targetPath =
        item.kind === 'workflow' && !item.isFile
          ? path.join(rootDir, ...item.subpath.split('/'))
          : (item.localPath ?? path.join(rootDir, ...item.subpath.split('/')))
      return {
        kind: item.kind,
        name: item.name,
        slug: item.slug ?? null,
        version: item.version,
        description: item.description,
        subpath: item.subpath,
        path: targetPath,
      }
    })
}
