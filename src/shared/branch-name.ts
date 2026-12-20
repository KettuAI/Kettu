// A worktree's branch name: the project's template filled in, and Git's rules for a new branch,
// shared so New session tells what the host will refuse before the send.

import { DEFAULT_BRANCH_TEMPLATE } from './git'

export const MAX_BRANCH_LENGTH = 100
export const MAX_BASE_REF_LENGTH = 250
export const MAX_BRANCH_TEMPLATE_LENGTH = 200

export interface TemplateValues {
  slug: string
  type?: string
  issue?: string
}

const PLACEHOLDER = /\{([^{}]*)\}/g
const HAS_PLACEHOLDER = /\{[^{}]*\}/
const KNOWN = new Set(['slug', 'type', 'issue'])

/** The first placeholder of the template other than `{slug}`, `{type}` and `{issue}`, or null. */
export function unknownPlaceholder(template: string): string | null {
  for (const match of templateOf(template).matchAll(PLACEHOLDER)) {
    if (!KNOWN.has(match[1]!)) return match[0]
  }
  return null
}

/**
 * Fills the template's `{slug}`, `{type}` and `{issue}`, or gives null when it holds another
 * placeholder; the result is not yet checked.
 */
export function fillBranchTemplate(template: string, values: TemplateValues): string | null {
  if (unknownPlaceholder(template) !== null) return null
  const issue = values.issue?.trim() ?? ''
  let filled = templateOf(template)
  if (issue === '') {
    // Drop one dash beside the missing issue, preferring the one after it.
    filled = filled.replace(/\{issue\}-|-\{issue\}|\{issue\}/g, '')
  }
  return filled.replace(PLACEHOLDER, (_, name: string) => {
    if (name === 'slug') return values.slug
    if (name === 'type') return values.type?.trim() || 'feat'
    return issue
  })
}

export type BranchProblem =
  | 'empty'
  | 'tooLong'
  | 'dash'
  | 'reserved'
  | 'special'
  | 'dots'
  | 'atBrace'
  | 'emptyComponent'
  | 'endsDot'
  | 'componentDot'
  | 'componentLock'

/** Syntax problems with a git branch name (all `git check-ref-format --branch` rules and leading `-`, without length truncation). */
export function branchFormatProblem(name: string): Exclude<BranchProblem, 'tooLong'> | null {
  if (name === '') return 'empty'
  if (name.startsWith('-')) return 'dash'
  if (name === '@' || name === 'HEAD') return 'reserved'
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return 'special'
  if (name.includes('..')) return 'dots'
  if (name.includes('@{')) return 'atBrace'
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) return 'emptyComponent'
  if (name.endsWith('.')) return 'endsDot'
  for (const component of name.split('/')) {
    if (component.startsWith('.')) return 'componentDot'
    if (component.endsWith('.lock')) return 'componentLock'
  }
  return null
}

/**
 * Why `git check-ref-format --branch` would refuse the name, or a leading `-`, which git would read
 * as an option, or more than 100 characters; null when it is usable.
 */
export function branchProblem(name: string): BranchProblem | null {
  return branchFormatProblem(name) ?? (name.length > MAX_BRANCH_LENGTH ? 'tooLong' : null)
}

/**
 * Validates a git base branch or ref name passed to worktree creation: rejects empty values,
 * leading `-` options, whitespace/control/revision-operator chars, `..`, `@{`, empty/dot/`.lock`
 * path components, standalone `@`, and values longer than 250 characters. Allows `HEAD`, local
 * branch names, remote-tracking refs (e.g. `origin/dev`), and full `refs/...` names.
 */
export function baseRefProblem(name: string): BranchProblem | null {
  if (name === '') return 'empty'
  if (name.length > MAX_BASE_REF_LENGTH) return 'tooLong'
  if (name === 'HEAD') return null
  if (name.startsWith('-')) return 'dash'
  if (name === '@') return 'reserved'
  // eslint-disable-next-line no-control-regex
  if (/[\s\x00-\x1f\x7f~^:?*[\\]/.test(name)) return 'special'
  if (name.includes('..')) return 'dots'
  if (name.includes('@{')) return 'atBrace'
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) return 'emptyComponent'
  if (name.endsWith('.')) return 'endsDot'
  for (const component of name.split('/')) {
    if (component.startsWith('.')) return 'componentDot'
    if (component.endsWith('.lock')) return 'componentLock'
  }
  return null
}

/** Whether `name` is syntactically safe as a worktree base branch/ref. */
export function isValidBaseRef(name: string): boolean {
  return baseRefProblem(name) === null
}

/**
 * Normalizes a worktree's source base ref into a clean target branch name for delivery cards and
 * merge actions (e.g. `origin/dev`, `refs/heads/dev`, or `refs/remotes/origin/dev` -> `dev`).
 * Returns null for empty values or non-branch placeholders such as `HEAD`.
 */
export function normalizeWorktreeBaseBranch(
  raw: string | null | undefined,
  remoteName?: string | null,
): string | null {
  if (typeof raw !== 'string') return null
  let value = raw.trim()
  if (!value || value === 'HEAD') return null
  if (value.startsWith('refs/heads/')) {
    value = value.slice('refs/heads/'.length)
  } else if (value.startsWith('refs/remotes/')) {
    const rest = value.slice('refs/remotes/'.length)
    const slash = rest.indexOf('/')
    value = slash > 0 ? rest.slice(slash + 1) : ''
  } else if (remoteName && value.startsWith(`${remoteName}/`)) {
    value = value.slice(remoteName.length + 1)
  } else if (!remoteName && value.startsWith('origin/')) {
    value = value.slice('origin/'.length)
  }
  return value && value !== 'HEAD' ? value : null
}

/**
 * Validates a project's branch template using the same rules the host applies on save: length,
 * known placeholders, and valid branch names both with and without an `{issue}` value.
 */
export function branchTemplateProblem(template: string): BranchProblem | 'placeholder' | null {
  if (template.length > MAX_BRANCH_TEMPLATE_LENGTH) return 'tooLong'
  if (unknownPlaceholder(template) !== null) return 'placeholder'
  for (const issue of ['', '1']) {
    const filled = fillBranchTemplate(template, { slug: 'slug', type: 'feat', issue })
    if (filled === null) return 'placeholder'
    const problem = branchProblem(filled)
    if (problem !== null) return problem
  }
  return null
}

export interface BranchTemplatePrefixParts {
  /** Whether the template contains `{slug}` and can have its `/`-delimited prefix edited inline. */
  editable: boolean
  /** Current prefix before `/` (with `{type}` resolved to its default when present). */
  prefix: string
  /** True when the raw prefix before `/` holds a placeholder such as `{type}` or `{issue}`. */
  dynamicPrefix: boolean
  /** Remaining template after the prefix and its `/`, e.g. `{slug}` or `{issue}-{slug}`. */
  rest: string
  /** Rendered literal text sitting between `/` and `{slug}` inside `rest` (empty for common templates). */
  literalBeforeSlug: string
}

/**
 * Splits a branch template into an editable `/`-delimited prefix and the rest around `{slug}`.
 * Templates without `{slug}` are marked non-editable so inline editing does not break them.
 */
export function splitBranchTemplatePrefix(template: string): BranchTemplatePrefixParts {
  const raw = templateOf(template)
  const slugIndex = raw.indexOf('{slug}')
  if (slugIndex === -1) {
    return { editable: false, prefix: '', dynamicPrefix: false, rest: raw, literalBeforeSlug: '' }
  }
  const head = raw.slice(0, slugIndex)
  const slashIndex = head.lastIndexOf('/')
  if (slashIndex === -1) {
    const literalBeforeSlug = head === '' ? '' : (fillBranchTemplate(head, { slug: '' }) ?? head)
    return {
      editable: true,
      prefix: '',
      dynamicPrefix: false,
      rest: raw,
      literalBeforeSlug,
    }
  }
  const rawPrefix = head.slice(0, slashIndex)
  const between = head.slice(slashIndex + 1)
  const prefix = rawPrefix === '' ? '' : (fillBranchTemplate(rawPrefix, { slug: '' }) ?? rawPrefix)
  const literalBeforeSlug =
    between === '' ? '' : (fillBranchTemplate(between, { slug: '' }) ?? between)
  return {
    editable: true,
    prefix,
    dynamicPrefix: HAS_PLACEHOLDER.test(rawPrefix),
    rest: raw.slice(slashIndex + 1),
    literalBeforeSlug,
  }
}

/** Replaces the `/`-delimited prefix of a branch template, preserving `{slug}` and any suffix/placeholders after `/`. */
export function applyBranchTemplatePrefix(template: string, nextPrefix: string): string {
  const parts = splitBranchTemplatePrefix(template)
  if (!parts.editable) return templateOf(template)
  return nextPrefix === '' ? parts.rest : `${nextPrefix}/${parts.rest}`
}

function templateOf(template: string): string {
  return template.trim() === '' ? DEFAULT_BRANCH_TEMPLATE : template
}
