// What in a prompt's text reads as a chip: the command it starts with, `@` mentions of attached
// or project files and of the session's terminals, and links. Chips are only how the text looks;
// the text is what is sent, with a ref for each terminal it mentions.

import { findSessionMentionTokens, type SessionMentionRef } from '@shared/bot-session-mentions'
import { findHostMentionTokens, type HostMentionRef } from '@shared/host-mentions'
import { findModelMentionTokens, type ModelMentionRef } from '@shared/model-mentions'
import type { BotAvatar } from '@shared/bots'
import {
  matchAttachmentForMention,
  minimalDisambiguatedPaths,
  normalizeMentionPath,
  type MentionAttachmentLike,
} from '@shared/composer-mentions'
import {
  githubIssueUrl,
  githubShortReferenceLinks,
  githubTextReferences,
  schemelessGitHubLinks,
  type GitHubRepository,
} from '@shared/git'
import type { PluginMentionRef } from '@shared/plugin-refs'
import type { PluginAsker } from '@shared/plugin-views'
import { findSkillTokens } from '@shared/slash'
import { currentLocale } from '@renderer/lib/i18n'
import type { DraftQuote } from './drafts'
import { findQuoteTokens } from './draft-quotes'
import { findSortedSkillTokens, leadingCommands } from './slash'

/** Metadata a Bot `@handle` chip carries so the composer and thread can render its avatar and name. */
export interface BotMentionRef {
  id: string
  handle: string
  name: string
  avatar: BotAvatar
  description?: string
}

/** What an `@` mention names, once resolved against the attachments and the project. */
export interface MentionTarget {
  kind: 'file' | 'folder' | 'image' | 'plugin' | 'bot' | SurfaceMention
  /** The Bot a `@handle` mention stands for. */
  bot?: BotMentionRef
  /** The item of a plugin it stands for; `name` is its title. */
  plugin?: PluginMentionRef
  /** The terminal, browser tab or device it stands for, and the name its tab shows. */
  surfaceId?: string
  name?: string
  /** The draft attachment it stands for, when one has its name. */
  attachmentKey?: string
  /** The path relative to the project, when the project has it. */
  path?: string
  thumb?: string | null
  /** Its attachment could not be read or is gone. */
  missing?: boolean
}

export type Chip =
  /** `stackable` when it can stand with others, each a capsule that is deleted whole. */
  | { kind: 'command'; from: number; to: number; name: string; stackable?: true }
  | { kind: 'skill'; from: number; to: number; name: string }
  | ({
      from: number
      to: number
      /** What the chip reads: a file's name, a folder's path with its slash. */
      label: string
      /** The lines it names, as `41–44`. */
      lines: string | null
    } & MentionTarget)
  | {
      kind: 'link'
      from: number
      to: number
      url: string
      host: string
      path: string
      local: boolean
    }
  | {
      kind: 'quote'
      from: number
      to: number
      quote: DraftQuote
      label: string
    }
  | {
      kind: 'session'
      from: number
      to: number
      session: SessionMentionRef
      label: string
    }
  | {
      kind: 'model'
      from: number
      to: number
      model: ModelMentionRef
      label: string
    }
  | {
      kind: 'host'
      from: number
      to: number
      host: HostMentionRef
      label: string
    }

export interface ChipContext {
  /** Exclusive leading slash command names (matched only at position 0). */
  commands: readonly string[]
  /** Those of `commands` that stack at the start of the text. */
  stackable?: readonly string[]
  /** Stackable skill names (matched at any word start in the text). */
  skills?: readonly string[]
  /** Pre-deduplicated, longest-first skill names hoisted by the editor facet. */
  sortedSkills?: readonly string[]
  /** What `@token` names, or null when nothing does and it stays text. */
  resolve: (token: string) => MentionTarget | null
  /** Resolves an inline quote token id (`[[quote:<id>]]`) in the composer draft, or null to leave text. */
  resolveQuote?: (id: string) => DraftQuote | null
  /** Resolves an inline project session token id (`[[session:<id>]]`) in a Bot composer draft. */
  resolveSession?: (id: string) => SessionMentionRef | null
  /** Resolves an inline agent & model assignment token id (`[[model:<id>]]`) in a composer draft or thread. */
  resolveModel?: (id: string) => ModelMentionRef | null
  /** Resolves an inline computer mention token id (`[[host:<id>]]`) in a composer draft or thread. */
  resolveHost?: (id: string) => HostMentionRef | null
  /** Current session `cwd` GitHub repository for resolving bare `#123` references; null keeps plain text. */
  githubRepo?: GitHubRepository | null
  /** All GitHub repositories in a multi-repo project so qualified `owner/repo#123` refs resolve even when `cwd` is a plain root folder. */
  githubRepos?: readonly GitHubRepository[]
}

// A full-width at sign is what some input methods type for `@`. A mention starts at a space, the
// start or text without spaces such as Chinese, as typing it does (`startsWord`), and ends at a
// space or at CJK punctuation, which a path seldom holds; CJK letters stay, as a file may be named
// in them.
const MENTION =
  /(^|\s|\P{ASCII})[@＠]([^\s\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]+)/gu
const MENTION_AT_END =
  /(^|\s|\P{ASCII})[@＠][^\s\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]*$/u

/** Where the mention that runs to the end of `before` starts, at its `@`; -1 for none. */
export function mentionEndingAt(before: string): number {
  const match = MENTION_AT_END.exec(before)
  return match ? match.index + match[1]!.length : -1
}
// A link ends at a space, a quote or a character of CJK text, which a URL never holds as typed.
const URL_TEXT = /https?:\/\/[^\s<>"'`\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+/g
// What a sentence puts after a mention or a link, which is not part of it.
const TRAILING = /[.,;:!?)\]}>'"。，；：！？）、]+$/
const SENTENCE_END = /[.,;:!?>'"]/
const OPENER: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
// `:41-44`, or `#L41-44` as Claude Code writes a range and `#L41-L44` as GitHub does.
const RANGE = /(?::(\d+)(?:[-–](\d+))?|#L(\d+)(?:-L?(\d+))?)$/

/** A mention's name and the lines after it: `usage-store.ts:41-44` is the file and `41–44`. */
export function splitLines(token: string): { name: string; lines: string | null } {
  const match = RANGE.exec(token)
  if (!match || match.index === 0) return { name: token, lines: null }
  const start = match[1] ?? match[3]!
  const end = match[2] ?? match[4]
  const lines = end && end !== start ? `${start}–${end}` : start
  return { name: token.slice(0, match.index), lines }
}

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$|\.localhost$/i

/** A link's host with its port, in full, and the rest trimmed of a bare `/`. */
export function linkParts(url: string): { host: string; path: string; local: boolean } | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (!parsed.hostname) return null
  const path = `${parsed.pathname}${parsed.search}${parsed.hash}`
  return {
    host: parsed.host,
    path: path === '/' ? '' : path,
    local: LOCAL_HOST.test(parsed.hostname),
  }
}

// About as much of an address as a chip's width shows in the interface face.
const LINK_CHARS = 44

/**
 * A link's path as its chip writes it: whole when the address fits, else its last segments after
 * `/…`, so the end that tells links apart, such as an issue number or a file name, stays.
 */
export function shortLinkPath(host: string, path: string): string {
  if (host.length + path.length <= LINK_CHARS) return path
  const end = path.search(/[?#]/)
  const segments = (end < 0 ? path : path.slice(0, end)).split('/').slice(1)
  let tail = (segments.pop() ?? '') + (end < 0 ? '' : path.slice(end))
  while (segments.length > 0) {
    const next = `${segments.at(-1)}/${tail}`
    if (host.length + '/…/'.length + next.length > LINK_CHARS) break
    tail = next
    segments.pop()
  }
  return segments.length === 0 ? path : `/…/${tail}`
}

const count = (text: string, char: string) => text.split(char).length - 1

/** A link without what ends the sentence around it, or a bracket it did not open. */
export function trimLink(url: string): string {
  let end = url.length
  for (;;) {
    const last = url[end - 1] ?? ''
    const kept = url.slice(0, end)
    if (SENTENCE_END.test(last)) end--
    else if (last in OPENER && count(kept, OPENER[last]!) < count(kept, last)) end--
    else return kept
  }
}

/**
 * The links in the text, each without the punctuation that ends a sentence after it. A GitHub
 * pull request or issue written without `https://` is one too, and when the project is linked to
 * a GitHub repository, `#123` (and `owner/repo#123`) outside inline code resolves as a link too.
 */
export function findLinks(
  text: string,
  githubRepo: GitHubRepository | null = null,
  githubRepos?: readonly GitHubRepository[],
): Extract<Chip, { kind: 'link' }>[] {
  const links: Extract<Chip, { kind: 'link' }>[] = []
  for (const match of text.matchAll(URL_TEXT)) {
    const url = trimLink(match[0])
    const parts = linkParts(url)
    if (!parts) continue
    links.push({ kind: 'link', from: match.index, to: match.index + url.length, url, ...parts })
  }
  for (const { from, to, url } of schemelessGitHubLinks(text)) {
    const parts = linkParts(url)
    if (!parts || links.some((link) => from < link.to && to > link.from)) continue
    links.push({ kind: 'link', from, to, url, ...parts })
  }
  if (githubRepo) {
    for (const { from, to, url } of githubShortReferenceLinks(text, githubRepo, {
      skipInlineCode: true,
    })) {
      const parts = linkParts(url)
      if (!parts || links.some((link) => from < link.to && to > link.from)) continue
      links.push({ kind: 'link', from, to, url, ...parts })
    }
  } else if (githubRepos && githubRepos.length > 0) {
    for (const ref of githubTextReferences(text, { skipInlineCode: true })) {
      if (!ref.owner || !ref.repo) continue
      const url = githubIssueUrl(ref.owner, ref.repo, ref.number)
      const parts = linkParts(url)
      if (!parts || links.some((link) => ref.from < link.to && ref.to > link.from)) continue
      links.push({ kind: 'link', from: ref.from, to: ref.to, url, ...parts })
    }
  }
  return links.sort((a, b) => a.from - b.from)
}

/** Every chip in the text, in order: the leading commands, inline quotes, mentions, links, and inline skills. */
export function findChips(text: string, context: ChipContext): Chip[] {
  const chips: Chip[] = []
  for (const command of leadingCommands(text, context.commands, context.stackable)) {
    const stackable = context.stackable?.includes(command.name)
    chips.push({ kind: 'command', ...command, ...(stackable ? { stackable: true } : {}) })
  }
  const taken = (from: number, to: number) => chips.some((c) => from < c.to && to > c.from)
  if (context.resolveQuote) {
    for (const quote of findQuoteTokens(text, context.resolveQuote)) {
      if (!taken(quote.from, quote.to)) {
        chips.push({ kind: 'quote', ...quote })
      }
    }
  }
  if (context.resolveSession) {
    for (const session of findSessionMentionTokens(text, context.resolveSession)) {
      if (!taken(session.from, session.to)) {
        chips.push({ kind: 'session', ...session })
      }
    }
  }
  if (context.resolveModel) {
    for (const model of findModelMentionTokens(text, context.resolveModel)) {
      if (!taken(model.from, model.to)) {
        chips.push({ kind: 'model', ...model })
      }
    }
  }
  if (context.resolveHost) {
    for (const host of findHostMentionTokens(text, context.resolveHost)) {
      if (!taken(host.from, host.to)) {
        chips.push({ kind: 'host', ...host })
      }
    }
  }
  type MentionChip = {
    from: number
    to: number
    label: string
    lines: string | null
  } & MentionTarget
  const fileChips: { chip: MentionChip; fullPath: string }[] = []
  for (const match of text.matchAll(MENTION)) {
    const from = match.index + match[1]!.length
    const found = resolveMention(match[2]!, context.resolve)
    if (!found) continue
    const { token, name, lines, target } = found
    const to = from + 1 + token.length
    if (taken(from, to)) continue
    const label = isSurfaceMention(target.kind)
      ? (target.name ?? name)
      : target.kind === 'bot'
        ? (target.bot?.name ?? target.name ?? name)
        : target.kind === 'plugin'
          ? name
          : target.kind === 'folder'
            ? name.endsWith('/')
              ? name
              : `${name}/`
            : basename(name)
    const chip: MentionChip = { ...target, from, to, label, lines }
    if (chip.kind === 'file' || chip.kind === 'image') {
      fileChips.push({ chip, fullPath: chip.path ?? name })
    }
    chips.push(chip)
  }
  if (fileChips.length >= 2) {
    const labels = minimalDisambiguatedPaths(fileChips.map((entry) => entry.fullPath))
    for (const { chip, fullPath } of fileChips) {
      const disambiguated = labels.get(normalizeMentionPath(fullPath))
      if (disambiguated) chip.label = disambiguated
    }
  }
  for (const link of findLinks(text, context.githubRepo ?? null, context.githubRepos)) {
    if (!taken(link.from, link.to)) chips.push(link)
  }
  if (context.sortedSkills && context.sortedSkills.length > 0) {
    for (const token of findSortedSkillTokens(text, context.sortedSkills)) {
      if (!taken(token.from, token.to)) {
        chips.push({ kind: 'skill', from: token.from, to: token.to, name: token.name })
      }
    }
  } else if (context.skills && context.skills.length > 0) {
    for (const token of findSkillTokens(text, context.skills)) {
      if (!taken(token.from, token.to)) {
        chips.push({ kind: 'skill', from: token.from, to: token.to, name: token.name })
      }
    }
  }
  return chips.sort((a, b) => a.from - b.from)
}

/** The attachments the text mentions, by key. */
export function mentioned(
  text: string,
  resolve: (token: string) => MentionTarget | null,
): Set<string> {
  const keys = new Set<string>()
  for (const chip of findChips(text, { commands: [], resolve })) {
    if ('attachmentKey' in chip && chip.attachmentKey) keys.add(chip.attachmentKey)
  }
  return keys
}

/** What `@token` names, as written or without the punctuation of the sentence after it. */
function resolveMention(token: string, resolve: ChipContext['resolve']) {
  for (const candidate of new Set([token, token.replace(TRAILING, '')])) {
    if (!candidate) continue
    const { name, lines } = splitLines(candidate)
    const target = resolve(name)
    if (target) return { token: candidate, name, lines, target }
  }
  return null
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** What a draft attachment is mentioned as: a file's or image's name, a folder's with `/`. */
export function mentionedAs(item: { name: string; kind: string }): string {
  return item.kind === 'folder' ? `${item.name}/` : item.name
}

/** What else of the session a message can mention, which the agent may then use. */
export type SurfaceMention = 'terminal' | 'page' | 'device'
const SURFACE_MENTIONS: readonly SurfaceMention[] = ['terminal', 'page', 'device']

export function isSurfaceMention(kind: string): kind is SurfaceMention {
  return (SURFACE_MENTIONS as readonly string[]).includes(kind)
}

/** A terminal, browser tab or device as a mention names it: its id and the name its tab shows. */
export interface MentionItem {
  id: string
  name: string
}

/** The session's terminals, browser tabs and devices that a message can mention. */
export interface MentionSurfaces {
  terminal: readonly MentionItem[]
  page: readonly MentionItem[]
  device: readonly MentionItem[]
}

export const NO_SURFACES: MentionSurfaces = { terminal: [], page: [], device: [] }

// Enough of an id to tell the session's terminals, tabs or devices apart; a device's id starts with
// its kind, so its own part after the last colon counts.
const SHORT_ID_CHARS = 8

function shortId(id: string): string {
  return id
    .slice(id.lastIndexOf(':') + 1)
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, SHORT_ID_CHARS)
}

/** How the text mentions a terminal, tab or device: its name, with spaces, would end the mention. */
export function surfaceMention(kind: SurfaceMention, id: string): string {
  return `@${kind}:${shortId(id)}`
}

/** A terminal, tab or device the text mentions as `<kind>:<short id>`, among `surfaces`. */
function surfaceOf(token: string, surfaces: MentionSurfaces): MentionTarget | null {
  const colon = token.indexOf(':')
  const kind = token.slice(0, colon)
  if (colon < 1 || !isSurfaceMention(kind)) return null
  const short = token.slice(colon + 1)
  if (!short) return null
  const item = surfaces[kind].find((entry) => shortId(entry.id) === short)
  return item ? { kind, surfaceId: item.id, name: item.name } : null
}

/** The terminals, tabs and devices the text mentions, as a prompt carries them, each once. */
export function surfaceRefs(
  text: string,
  resolve: (token: string) => MentionTarget | null,
): SurfaceRef[] {
  const refs = new Map<string, SurfaceRef>()
  for (const chip of findChips(text, { commands: [], resolve })) {
    if (!('surfaceId' in chip) || !chip.surfaceId) continue
    const id = chip.surfaceId
    const ref: SurfaceRef | null =
      chip.kind === 'terminal'
        ? { kind: 'terminal', terminalId: id, name: chip.label }
        : chip.kind === 'page'
          ? { kind: 'page', tabId: id, name: chip.label }
          : chip.kind === 'device'
            ? { kind: 'device', deviceId: id, name: chip.label }
            : null
    if (ref) refs.set(`${chip.kind}:${id}`, ref)
  }
  return [...refs.values()]
}

/**
 * The items of plugins the text mentions, as a prompt carries them, each once, with the language
 * their plugins are to answer in.
 */
export function pluginRefs(
  text: string,
  resolve: (token: string) => MentionTarget | null,
): (PluginMentionRef & PluginAsker)[] {
  const refs = new Map<string, PluginMentionRef>()
  for (const chip of findChips(text, { commands: [], resolve })) {
    if (chip.kind !== 'plugin' || !chip.plugin) continue
    const { pluginId, source, item } = chip.plugin
    refs.set(`${pluginId}\n${source}\n${item}`, chip.plugin)
  }
  const locale = currentLocale()
  return [...refs.values()].map((ref) => ({ ...ref, locale }))
}

export type SurfaceRef =
  | { kind: 'terminal'; terminalId: string; name: string }
  | { kind: 'page'; tabId: string; name: string }
  | { kind: 'device'; deviceId: string; name: string }

/**
 * Resolves a mention against the session's terminals and the attachments first, by the name it is
 * written as, then against the project's files and folders by path.
 */
export function mentionResolver(
  attachments: readonly MentionAttachmentLike[],
  project: { files: ReadonlySet<string>; folders: ReadonlySet<string> } | null,
  surfaces: MentionSurfaces = NO_SURFACES,
  plugins: readonly PluginMentionRef[] = [],
  bots: readonly BotMentionRef[] = [],
): (token: string) => MentionTarget | null {
  return (token) => {
    const surface = surfaceOf(token, surfaces)
    if (surface) return surface
    const item = matchAttachmentForMention(token, attachments)
    if (item) {
      const kind = item.kind === 'folder' ? 'folder' : item.kind === 'image' ? 'image' : 'file'
      const normalized = normalizeMentionPath(token)
      const path =
        item.path !== undefined
          ? normalizeMentionPath(item.path)
          : project &&
              (kind === 'folder'
                ? project.folders.has(`${normalized}/`)
                : project.files.has(normalized))
            ? normalized
            : undefined
      return {
        kind,
        attachmentKey: item.key,
        ...(path !== undefined ? { path } : {}),
        thumb: item.thumb ?? null,
        missing: item.status === 'failed',
      }
    }
    const mentioned = plugins.find((ref) => ref.word === token)
    if (mentioned) return { kind: 'plugin', name: mentioned.name, plugin: mentioned }
    const lower = token.toLowerCase()
    const bot = bots.find((entry) => entry.handle.toLowerCase() === lower)
    if (bot) return { kind: 'bot', name: bot.name, bot }
    if (!project) return null
    const path = token.replace(/^\.\//, '')
    if (project.files.has(path)) return { kind: 'file', path }
    const folder = path.endsWith('/') ? path : `${path}/`
    if (project.folders.has(folder)) return { kind: 'folder', path: folder.slice(0, -1) }
    return null
  }
}
