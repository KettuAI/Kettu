// The GitHub repositories the skills catalog reads, as the app ships them, and how one repository's
// tarball or file tree becomes its skills: each SKILL.md under the folders it lists, named by its frontmatter,
// with its license and the tools it lets the agent use without asking.

import {
  SKILL_NAME,
  resolveSkillName,
  skillNameProblem,
  type ResolvedSkillName,
  type SkillCategory,
  type SkillSize,
  type SkillTrust,
} from '@shared/marketplace'
import { frontmatter, frontmatterLists } from './frontmatter'
import { LocalizedError, logText } from '../localized-error'
import type { RepositoryTree, TreeFile } from './github-tree'
import {
  folderEntries,
  folderFiles,
  limitMessage,
  overLimit,
  type FolderLimits,
  type OverLimit,
  type TarFile,
  type Tarball,
} from './tarball'

export interface SkillRepositorySpec {
  owner: string
  repo: string
  branch: string
  /** As GitHub shows the account's name. */
  publisher: string
  trust: SkillTrust
  /** 该仓库下技能的默认场景分类。 */
  category?: SkillCategory
  /**
   * The folders whose SKILL.md files are skills, at any depth under them: `*` stands for any part
   * of one folder's name, and '' is the repository's root. Folders under them that start with a
   * dot are the repository's own and never read.
   */
  read: readonly string[]
  /** Folders under those to leave out, the same way, and every skill in them. */
  skip?: readonly string[]
  /** What the repository says its license is, when it holds no license file. */
  license?: string
  /**
   * Read from the repository's file tree instead of its archive, for one that holds a few skills
   * beside a large project: the catalog takes each SKILL.md, and the rest of a skill's folder is
   * read when its page is opened or it is installed.
   */
  byFolder?: true
}

/**
 * 2026-12 Marketplace v2 统一技能目录源：
 * 厂商自己的仓库统一标记为 `trust: 'official'`，去除物种分裂，同时赋予默认场景分类以便前端按场景浏览。
 */
export const SKILL_REPOSITORIES: readonly SkillRepositorySpec[] = [
  repo('anthropics/skills', 'Anthropic', 'official', 'documents', ['skills']),
  repo('obra/superpowers', 'Jesse Vincent', 'community', 'development', ['skills']),
  repo('mattpocock/skills', 'Matt Pocock', 'community', 'development', ['skills'], {
    skip: ['skills/in-progress'],
  }),
  repo('addyosmani/agent-skills', 'Addy Osmani', 'community', 'frontend', ['skills']),
  repo('trailofbits/skills', 'Trail of Bits', 'verified', 'security', ['plugins/*/skills']),
  // Its Figma skills are under Figma's own terms, and `.system` holds Codex's built-in ones.
  repo('openai/skills', 'OpenAI', 'official', 'development', ['skills/.curated'], {
    skip: ['skills/.curated/figma*'],
  }),
  // Its README and frontmatter say MIT; it has no license file.
  repo('vercel-labs/agent-skills', 'Vercel Labs', 'official', 'frontend', ['skills'], {
    license: 'MIT',
  }),
  repo('emilkowalski/skills', 'Emil Kowalski', 'community', 'design', ['skills']),
  repo('cloudflare/skills', 'Cloudflare', 'official', 'cloud', ['skills']),
  repo('supabase/agent-skills', 'Supabase', 'official', 'backend', ['skills']),
  repo('prisma/skills', 'Prisma', 'official', 'backend', ['']),
  repo('expo/skills', 'Expo', 'official', 'frontend', ['plugins/*/skills']),
  repo('google-gemini/gemini-skills', 'Google Gemini', 'official', 'development', ['skills']),
  repo('firebase/agent-skills', 'Firebase', 'official', 'backend', ['skills']),
  repo('google-labs-code/stitch-skills', 'Google Labs', 'official', 'design', ['plugins/*/skills']),
  repo('flutter/agent-plugins', 'Flutter', 'official', 'frontend', ['skills']),
  repo('angular/skills', 'Angular', 'official', 'frontend', ['']),
  repo('sveltejs/ai-tools', 'Svelte', 'official', 'frontend', ['tools/skills']),
  repo('dotnet/skills', '.NET', 'official', 'development', ['plugins/*/skills']),
  repo('microsoft/playwright-cli', 'Microsoft', 'official', 'automation', ['skills']),
  repo('browserbase/skills', 'Browserbase', 'official', 'automation', ['skills']),
  repo('browser-use/browser-use', 'Browser Use', 'official', 'automation', ['skills']),
  repo('huggingface/skills', 'Hugging Face', 'official', 'research', ['skills']),
  repo('tavily-ai/skills', 'Tavily', 'official', 'research', ['skills']),
  repo('langchain-ai/langchain-skills', 'LangChain', 'official', 'development', ['skills']),
  repo('stripe/ai', 'Stripe', 'official', 'backend', ['skills']),
  repo('clerk/skills', 'Clerk', 'official', 'backend', ['skills']),
  repo('resend/resend-skills', 'Resend', 'official', 'backend', ['skills']),
  repo('sanity-io/agent-toolkit', 'Sanity', 'official', 'backend', ['skills']),
  repo('apollographql/skills', 'Apollo GraphQL', 'official', 'backend', ['skills']),
  repo('neondatabase/agent-skills', 'Neon', 'official', 'backend', ['skills']),
  repo('mongodb/agent-skills', 'MongoDB', 'official', 'backend', ['skills']),
  repo('redis/agent-skills', 'Redis', 'official', 'backend', ['skills']),
  repo('ClickHouse/agent-skills', 'ClickHouse', 'official', 'backend', ['skills']),
  repo('WordPress/agent-skills', 'WordPress', 'official', 'development', ['skills'], {
    branch: 'trunk',
  }),
  repo('getsentry/sentry-for-ai', 'Sentry', 'official', 'development', ['src/skills']),
  repo('grafana/skills', 'Grafana Labs', 'official', 'cloud', ['skills']),
  repo('hashicorp/agent-skills', 'HashiCorp', 'official', 'cloud', ['plugins/*/skills']),
  repo('pulumi/agent-skills', 'Pulumi', 'official', 'cloud', ['pulumi/skills', 'migration/skills']),
  repo('netlify/context-and-tools', 'Netlify', 'official', 'cloud', ['skills']),
  repo('cloudflare/security-audit-skill', 'Cloudflare', 'official', 'security', ['skills']),
  repo('obsidianmd/obsidian-skills', 'Obsidian', 'official', 'documents', [
    'plugins/obsidian/skills',
  ]),
  repo('larksuite/cli', 'Lark', 'official', 'documents', ['skills']),
  // Its README says it is not an officially supported Google product.
  repo('googleworkspace/cli', 'Google Workspace', 'verified', 'documents', ['skills/gws-*']),
  repo('antfu/skills', 'Anthony Fu', 'community', 'frontend', ['skills']),
  repo('jakubkrehel/skills', 'Jakub Krehel', 'community', 'design', ['skills']),
  repo('blader/humanizer', 'Siqi Chen', 'community', 'documents', ['']),
  repo('coreyhaines31/marketingskills', 'Corey Haines', 'community', 'documents', ['skills']),
  repo('heygen-com/hyperframes', 'HeyGen', 'official', 'design', ['skills'], { byFolder: true }),
  repo('upstash/context7', 'Upstash', 'official', 'development', ['skills'], {
    branch: 'master',
    byFolder: true,
  }),
  repo('shadcn-ui/ui', 'shadcn', 'official', 'frontend', ['skills'], { byFolder: true }),
  repo('aws/agent-toolkit-for-aws', 'AWS', 'official', 'cloud', ['skills/core-skills'], {
    byFolder: true,
  }),
  repo('microsoft/azure-skills', 'Microsoft', 'official', 'cloud', ['skills'], { byFolder: true }),
  repo('alibaba/open-code-review', 'Alibaba', 'official', 'development', ['skills'], {
    byFolder: true,
  }),
  repo('vercel-labs/agent-browser', 'Vercel Labs', 'official', 'automation', ['skills'], {
    byFolder: true,
  }),
  repo('Leonxlnx/taste-skill', 'Leonxlnx', 'community', 'design', ['skills'], { byFolder: true }),
  repo('tt-a1i/archify', 'tt-a1i', 'community', 'design', [''], { byFolder: true }),
  repo('pbakaus/impeccable', 'Paul Bakaus', 'community', 'design', ['plugin/skills'], {
    byFolder: true,
  }),
  repo('cathrynlavery/diagram-design', 'Cathryn Lavery', 'community', 'design', ['skills'], {
    byFolder: true,
  }),
  repo('mvanhorn/last30days-skill', 'Matt Van Horn', 'community', 'research', ['skills'], {
    byFolder: true,
  }),
  repo('DietrichGebert/ponytail', 'Dietrich Gebert', 'community', 'development', ['skills'], {
    byFolder: true,
  }),
  repo('JuliusBrussee/caveman', 'Julius Brussee', 'community', 'development', ['skills'], {
    byFolder: true,
  }),
]

function repo(
  id: string,
  publisher: string,
  trust: SkillTrust,
  category: SkillCategory,
  read: string[],
  more: Partial<Pick<SkillRepositorySpec, 'branch' | 'skip' | 'license' | 'byFolder'>> = {},
): SkillRepositorySpec {
  const [owner, name] = id.split('/') as [string, string]
  return { owner, repo: name, branch: 'main', publisher, trust, category, read, ...more }
}

/** 按技能名称与描述细化场景分类，避免单个综合仓库把所有技能塞进同一大类。 */
export function inferSkillCategory(
  name: string,
  description: string,
  fallback: SkillCategory = 'development',
): SkillCategory {
  const text = `${name} ${description}`.toLowerCase()
  if (
    /\b(pdf|docx|xlsx|pptx|word|excel|powerpoint|spreadsheet|slides?|deck|document|doc-coauthoring|internal-comms)\b/.test(
      text,
    )
  ) {
    return 'documents'
  }
  if (
    /\b(security|audit|vuln|vulnerability|fuzz|sarif|semgrep|codeql|crypto|pentest|supply-chain|threat)\b/.test(
      text,
    )
  ) {
    return 'security'
  }
  if (
    /\b(design|ui-ux|typography|animation|motion|brand|theme|canvas-design|algorithmic-art|slack-gif)\b/.test(
      text,
    )
  ) {
    return 'design'
  }
  if (
    /\b(react|nextjs|next\.js|frontend|tailwind|css|html|svelte|vue|expo|react-native|swiftui|mobile|ios|android|web-design)\b/.test(
      text,
    )
  ) {
    return 'frontend'
  }
  if (
    /\b(cloudflare|workers?|wrangler|r2|d1|kv|durable-objects|vercel|deploy|docker|kubernetes|aws|gcp|azure|cloud|terraform)\b/.test(
      text,
    )
  ) {
    return 'cloud'
  }
  if (
    /\b(supabase|prisma|postgres|postgresql|mysql|sqlite|sql|database|schema|migration|graphql|backend|api|server|mcp-builder)\b/.test(
      text,
    )
  ) {
    return 'backend'
  }
  if (/\b(research|scrape|crawl|search|literature|paper|analysis|benchmark)\b/.test(text)) {
    return 'research'
  }
  if (
    /\b(automation|workflow|cron|schedule|playwright|webapp-testing|browser|ci-cd|github-actions)\b/.test(
      text,
    )
  ) {
    return 'automation'
  }
  return fallback
}

export const repositoryId = (spec: SkillRepositorySpec): string => `${spec.owner}/${spec.repo}`

export const repositoryUrl = (spec: SkillRepositorySpec): string =>
  `https://github.com/${spec.owner}/${spec.repo}`

export const SKILL_FILE = 'SKILL.md'
export const SKILL_MD_BYTES = 256 * 1024
const DESCRIPTION_CHARS = 1024
const LICENSE_CHARS = 100
const TOOLS = 64
const TOOL_CHARS = 200

/** A skill of a repository as the catalog keeps it. */
export interface CatalogEntry {
  name: string
  description: string
  /** Its folder in the repository. */
  path: string
  license: string | null
  allowedTools: string[]
  /** The limit its folder is over: it is listed, but cannot be installed. */
  over?: OverLimit
  /** What its folder holds in all; only for one read by folder. */
  size?: SkillSize
}

/** The limits of a skill whose files are held in memory: from an archive, a folder or a listing. */
export const SKILL_LIMITS: FolderLimits = { files: 1_000, bytes: 50 * 1024 * 1024 }
/** Those of a skill read file by file from GitHub, each written to the disk as it comes. */
export const TREE_SKILL_LIMITS: FolderLimits = { files: 5_000, bytes: 250 * 1024 * 1024 }
export const limitsOf = (spec: SkillRepositorySpec): FolderLimits =>
  spec.byFolder ? TREE_SKILL_LIMITS : SKILL_LIMITS

/** Whether a folder's path is a pattern's folder or inside it; `*` stands for any part of a name. */
function within(pattern: string, folder: string): boolean {
  if (pattern === '') return true
  const want = pattern.split('/')
  const parts = folder === '' ? [] : folder.split('/')
  if (parts.length < want.length) return false
  return want.every((part, i) => globPart(part).test(parts[i]!))
}

function globPart(part: string): RegExp {
  const escaped = part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')
  return new RegExp(`^${escaped}$`)
}

/** The folder of each skill the repository's listed folders hold, outermost first, once each. */
export function listedSkillDirs(
  archive: { files: readonly { path: string }[] },
  spec: SkillRepositorySpec,
): string[] {
  const dirs = archive.files
    .map((file) => file.path)
    .filter((file) => file === SKILL_FILE || file.endsWith(`/${SKILL_FILE}`))
    .map((file) => file.slice(0, Math.max(0, file.length - SKILL_FILE.length - 1)))
    .filter((dir) =>
      spec.read.some((pattern) => {
        if (!within(pattern, dir)) return false
        const depth = pattern === '' ? 0 : pattern.split('/').length
        const below = dir === '' ? [] : dir.split('/').slice(depth)
        return !below.some((part) => part.startsWith('.'))
      }),
    )
    .filter((dir) => !(spec.skip ?? []).some((pattern) => within(pattern, dir)))
    .sort()
  // A SKILL.md inside another skill's folder is one of its files, not a skill of its own.
  return dirs.filter((dir, i) => !dirs.slice(0, i).some((outer) => dir.startsWith(`${outer}/`)))
}

/**
 * A skill's name and description from its SKILL.md, or why it is not one Kettu keeps. The name has
 * to be valid as it stands, as in a plugin and a listing; a skill the user adds goes through
 * `importedSkillFields`, and the catalog's through `namedSkills`.
 */
export function skillFields(text: string, fallback: string): { name: string; description: string } {
  const fields = frontmatter(text)
  const name = (fields.name ?? fallback).trim()
  if (!SKILL_NAME.test(name)) {
    throw new LocalizedError({ key: 'marketSkills.badName', params: { name } })
  }
  return { name, description: skillDescription(fields.description, name) }
}

function skillDescription(text: string | undefined, name: string): string {
  const description = (text ?? '').replace(/\s+/g, ' ').trim()
  if (description === '') {
    throw new LocalizedError({ key: 'marketSkills.noDescription', params: { name } })
  }
  return description.slice(0, DESCRIPTION_CHARS)
}

export interface ImportedSkillFields extends ResolvedSkillName {
  /** The name the SKILL.md gives, or the folder's without one. */
  declared: string
  description: string
}

/** A SKILL.md's fields for a skill the user adds, under a name made for it when its own is not valid. */
export function importedSkillFields(text: string, folder: string): ImportedSkillFields {
  const fields = frontmatter(text)
  const declared = fields.name?.trim() || folder.trim()
  const resolved = resolveSkillName(declared, folder)
  const description = skillDescription(fields.description, resolved.displayName ?? declared)
  return { ...resolved, declared, description }
}

/**
 * The tools a SKILL.md's `allowed-tools` names: a YAML list, or one line split at commas and
 * spaces outside parentheses, since a rule such as `Bash(npx expo *)` holds spaces.
 */
export function allowedTools(text: string): string[] {
  return toolsNamed(text)
    .filter((tool) => tool.length <= TOOL_CHARS)
    .slice(0, TOOLS)
}

/** The same, however many and long they are. */
export function toolsNamed(text: string): string[] {
  const list = frontmatterLists(text)['allowed-tools']
  const line = frontmatter(text)['allowed-tools']
  const items = list ?? (line === undefined ? [] : splitTools(line))
  const tools = items.map((item) =>
    item
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2')
      .trim(),
  )
  return [...new Set(tools)].filter((tool) => tool !== '')
}

function splitTools(line: string): string[] {
  const text = line.trim().replace(/^\[(.*)\]$/s, '$1')
  const out: string[] = []
  let depth = 0
  let current = ''
  for (const char of text) {
    if (char === '(') depth++
    else if (char === ')') depth = Math.max(0, depth - 1)
    if (depth === 0 && (char === ',' || /\s/.test(char))) {
      out.push(current)
      current = ''
    } else {
      current += char
    }
  }
  out.push(current)
  return out
}

const LICENSE_FILE = /^(licen[cs]e|copying)(\.(txt|md))?$/i

/** The SPDX id of a well-known license's text; null for any other. */
export function licenseOfText(text: string): string | null {
  const head = text.slice(0, 4096)
  if (/Apache License,?\s+Version 2\.0/i.test(head)) return 'Apache-2.0'
  if (/Attribution-ShareAlike 4\.0 International/i.test(head)) return 'CC-BY-SA-4.0'
  if (/Attribution 4\.0 International/i.test(head)) return 'CC-BY-4.0'
  if (/Mozilla Public License,?\s+(Version|v\.?)\s*2\.0/i.test(head)) return 'MPL-2.0'
  // The notice says which versions apply; the license's own text, alone, does not.
  const grant =
    /GNU General Public License as published by\s+the Free Software Foundation[;,] either version ([23]) of the License,? or\s+\(at your option\) any later version/i.exec(
      head,
    )
  if (grant) return `GPL-${grant[1]}.0-or-later`
  const gpl = /GNU General Public License\s+Version ([23]),/i.exec(head)
  if (gpl) return `GPL-${gpl[1]}.0`
  if (/\bMIT License\b|Permission is hereby granted, free of charge/i.test(head)) return 'MIT'
  if (/\bISC License\b/i.test(head)) return 'ISC'
  if (/This is free and unencumbered software released into the public domain/i.test(head)) {
    return 'Unlicense'
  }
  if (/Redistribution and use in source and binary forms/i.test(head)) {
    return /Neither the name/i.test(head) ? 'BSD-3-Clause' : 'BSD-2-Clause'
  }
  return null
}

/** The license file at the top of a folder's files, by their paths inside it. */
function licenseFile(files: readonly Pick<TarFile, 'path' | 'data'>[]): string | null {
  const file = files.find((item) => !item.path.includes('/') && LICENSE_FILE.test(item.path))
  if (!file) return null
  return licenseOfText(file.data.subarray(0, 4096).toString('utf8')) ?? file.path
}

/** A repository's license: its license file's, else what the list says it is. */
export function repositoryLicense(tarball: Tarball, spec: SkillRepositorySpec): string | null {
  return licenseFile(tarball.files) ?? spec.license ?? null
}

/**
 * A skill's license: what its SKILL.md says, unless that points at a license file in its folder,
 * then that file's; else the repository's.
 */
export function skillLicense(
  text: string,
  files: readonly Pick<TarFile, 'path' | 'data'>[],
  repository: string | null,
): string | null {
  const said = (frontmatter(text).license ?? '').replace(/\s+/g, ' ').trim()
  const file = licenseFile(files)
  const named = files.some(
    (item) =>
      !item.path.includes('/') &&
      LICENSE_FILE.test(item.path) &&
      said.toLowerCase().includes(item.path.toLowerCase()),
  )
  if (said !== '' && !named) return said.slice(0, LICENSE_CHARS)
  return file ?? repository
}

/** A skill of a repository, with its files by their paths in its folder. */
export interface RepositorySkill {
  entry: CatalogEntry
  files: TarFile[]
  /** Every file of its folder, by the same paths, when `files` holds only some of them. */
  pending?: TreeFile[]
}

export interface RepositorySkills {
  skills: RepositorySkill[]
  /** What is left out, with the reason. */
  left: { path: string; reason: string }[]
}

/** A skill's folder in a repository, before it has its name. */
interface FoundSkill {
  dir: string
  files: TarFile[]
  over?: OverLimit
  pending?: TreeFile[]
  size?: SkillSize
}

/** The names the skills of a repository's copy before had, by their folders. */
export type NamesBefore = ReadonlyMap<string, string>

/**
 * Names the skills found in a repository. A valid name in a SKILL.md stays, for the first by path
 * of any two with it. Of any other the part after its `namespace::` is taken, or the folder's name
 * when that part is not valid or not the only one; what such a skill was named before stays, since
 * installed skills are known by it. The SKILL.md itself is not changed.
 */
function namedSkills(
  found: readonly FoundSkill[],
  repository: string | null,
  spec: SkillRepositorySpec,
  before: NamesBefore,
): RepositorySkills {
  const left: RepositorySkills['left'] = []
  const read = found.flatMap((item) => {
    const text = item.files
      .find((file) => file.path === SKILL_FILE)!
      .data.subarray(0, SKILL_MD_BYTES)
      .toString('utf8')
    const fields = frontmatter(text)
    const folder = item.dir.split('/').pop() || spec.repo
    const declared = (fields.name ?? folder).trim()
    const own = SKILL_NAME.test(declared)
    const short = declared.includes('::') ? declared.split('::').pop()!.trim() : ''
    const names = own ? [declared] : [short, folder].filter((name) => !skillNameProblem(name))
    try {
      const description = skillDescription(fields.description, declared)
      if (names.length === 0) {
        throw new LocalizedError({ key: 'marketSkills.badName', params: { name: declared } })
      }
      return [{ ...item, text, description, own, short, names }]
    } catch (error) {
      left.push({ path: item.dir, reason: logText(error) })
      return []
    }
  })
  type Read = (typeof read)[number]
  const named = new Map<string, Read>()
  const take = (item: Read, name: string | undefined): void => {
    if (name === undefined || !item.names.includes(name) || named.has(name)) return
    if (![...named.values()].includes(item)) named.set(name, item)
  }
  const shared = (item: Read) =>
    read.some((other) => other !== item && !other.own && other.short === item.short)
  const others = read.filter((item) => !item.own)
  for (const item of read) if (item.own) take(item, item.names[0])
  for (const item of others) take(item, before.get(item.dir))
  for (const item of others) if (!shared(item)) take(item, item.short)
  for (const item of others) for (const name of item.names.toReversed()) take(item, name)

  const nameOf = new Map([...named].map(([name, item]) => [item, name]))
  const skills = read.flatMap((item): RepositorySkill[] => {
    const { dir, files, over, pending, size, text, description } = item
    const name = nameOf.get(item)
    if (name === undefined) {
      const taken = item.names[0]!
      const same = new LocalizedError({
        key: 'marketSkills.sameName',
        params: { path: named.get(taken)!.dir, name: taken },
      })
      left.push({ path: dir, reason: logText(same) })
      return []
    }
    const entry: CatalogEntry = {
      name,
      description,
      path: dir,
      license: skillLicense(text, files, repository),
      allowedTools: allowedTools(text),
      ...(over && { over }),
      ...(size && { size }),
    }
    return [{ entry, files, ...(pending && { pending }) }]
  })
  return { skills, left }
}

/** Whether the catalog shows a skill by the file: its SKILL.md and the license files beside it. */
export const isShownFile = (file: string): boolean => file === SKILL_FILE || LICENSE_FILE.test(file)

/** Those files of a skill, which are held in memory however large the skill may be. */
function shownFiles<F extends { path: string }>(
  files: readonly F[],
  size: (file: F) => number,
): F[] {
  const shown = files.filter((file) => isShownFile(file.path))
  const over = overLimit(shown, SKILL_LIMITS, size)
  if (over) throw new LocalizedError(limitMessage(over, SKILL_LIMITS))
  return shown
}

/**
 * The skills of a repository's tarball: one for each SKILL.md under its listed folders, named as
 * `namedSkills` says. One over the limits comes with the files it is shown by alone.
 */
export function repositorySkills(
  tarball: Tarball,
  spec: SkillRepositorySpec,
  limits: FolderLimits,
  before: NamesBefore = new Map(),
): RepositorySkills {
  const found: FoundSkill[] = []
  const left: RepositorySkills['left'] = []
  for (const dir of listedSkillDirs(tarball, spec)) {
    try {
      const files = folderFiles(tarball, dir, null)
      const size = (file: TarFile) => file.data.length
      const over = overLimit(files, limits, size)
      found.push(over ? { dir, files: shownFiles(files, size), over } : { dir, files })
    } catch (error) {
      left.push({ path: dir, reason: logText(error) })
    }
  }
  const named = namedSkills(found, repositoryLicense(tarball, spec), spec, before)
  return { skills: named.skills, left: [...left, ...named.left] }
}

/** The files of one folder of a repository's tree, refused as `folderFiles` refuses an archive's. */
export function treeFolder(
  tree: RepositoryTree,
  folder: string,
  limits: FolderLimits | null,
): TreeFile[] {
  const unsafe = tree.unsafe.find((path) => folder === '' || path.startsWith(`${folder}/`))
  if (unsafe !== undefined) {
    throw new LocalizedError({ key: 'marketSkills.github.unsafePath', params: { path: unsafe } })
  }
  return folderEntries(tree, folder, limits, (file) => file.size)
}

/**
 * As `repositorySkills`, from a repository's file tree: `read` is asked once, for each SKILL.md and
 * the license files beside them and at the repository's top. A read that fails fails them all.
 */
export async function treeSkills(
  tree: RepositoryTree,
  spec: SkillRepositorySpec,
  limits: FolderLimits,
  read: (files: TreeFile[]) => Promise<Map<string, Buffer>>,
  before: NamesBefore = new Map(),
): Promise<RepositorySkills> {
  const left: RepositorySkills['left'] = []
  const folders: { dir: string; files: TreeFile[]; first: TreeFile[]; over?: OverLimit }[] = []
  for (const dir of listedSkillDirs(tree, spec)) {
    try {
      const files = treeFolder(tree, dir, null)
      const size = (file: TreeFile) => file.size
      const over = overLimit(files, limits, size)
      folders.push({ dir, files, first: shownFiles(files, size), ...(over && { over }) })
    } catch (error) {
      left.push({ path: dir, reason: logText(error) })
    }
  }
  const top = tree.files.filter((file) => LICENSE_FILE.test(file.path)).slice(0, 1)
  const inRepository = ({ dir, first }: (typeof folders)[number]) =>
    first.map((file) => ({ ...file, path: dir === '' ? file.path : `${dir}/${file.path}` }))
  const data = await read([...top, ...folders.flatMap(inRepository)])
  const withData = (files: TreeFile[]): TarFile[] =>
    files.map(({ path, sha, mode }) => ({ path, mode, data: data.get(sha)! }))
  const repository = licenseFile(withData(top)) ?? spec.license ?? null
  const found = folders.map(({ dir, files, first, over }) => ({
    dir,
    files: withData(first),
    size: { files: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0) },
    ...(over ? { over } : first.length < files.length && { pending: files }),
  }))
  const named = namedSkills(found, repository, spec, before)
  return { skills: named.skills, left: [...left, ...named.left] }
}
