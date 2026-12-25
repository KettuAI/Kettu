// Session references mentioned from the composer's `@` menu, sidebar drag, or row context menu:
// candidate filtering for regular chats (and permission-scoped filtering for Bot chats), inline
// `[[session:<id>]]` token parsing, and structured prompt serialization/parsing so agents receive
// exact `sessionId` / `projectPath` / `hostId` / `status` context for `get_session`,
// `read_session_history`, and `send_message`.

import { grantLevelForTarget, grantLevelRank } from './bot-grants'
import {
  botProjectBasename,
  type BotGrant,
  type BotGrantLevel,
  type BotTemporaryGrant,
  type BotWorkVisibility,
} from './bots'
import type { Platform } from './platform'
import type { AgentId } from './agents'
import type { SessionSummary } from './agent-host'
import {
  resolveDelegatedTargetHostId,
  resolveRemoteDispatchTargetHostId,
} from './cross-host-delegation'
import { rawSessionId } from './session-keys'

/** Maximum number of distinct sessions referenced in a single message. */
export const SESSION_MENTION_LIMIT = 12

/** Inline token syntax representing a referenced session inside the composer editor. */
const SESSION_TOKEN_RE = /\[\[session:([A-Za-z0-9_-]+)\]\]/g
const SESSION_TOKEN_ID_RE = /^[A-Za-z0-9_-]+$/

const GENERAL_HEADER =
  'Referenced sessions (the user picked these; read them with get_session / read_session_history and message them with send_message, using the exact id):'
const GENERAL_HEADER_BACKTICKED =
  'Referenced sessions (the user picked these; read them with `get_session` / `read_session_history` and message them with `send_message`, using the exact id):'
const LEGACY_SINGLE_HEADER =
  'Referenced project session (use `get_session`, `read_session_history`, or `send_message` with exact `id`):'
const LEGACY_PLURAL_HEADER =
  'Referenced project sessions (use `get_session`, `read_session_history`, or `send_message` with exact `id`):'

/** The lines a block of referenced sessions starts with. */
export const SESSION_MENTION_HEADERS: readonly string[] = [
  GENERAL_HEADER,
  GENERAL_HEADER_BACKTICKED,
  LEGACY_SINGLE_HEADER,
  LEGACY_PLURAL_HEADER,
]
const KNOWN_HEADERS = new Set(SESSION_MENTION_HEADERS)

const SESSION_LINE_RE =
  /^- \[(.+)\]\(kettu:\/\/session\/([^)\s]+)\) \(`sessionId`: `([^`\r\n]+)`, `project`: `([^`\r\n]+)`(?:, `host`: `([^`\r\n]+)`)?(?:, `hostName`: `([^`\r\n]+)`)?(?:, `status`: `([^`\r\n]+)`)?\)$/

/** A session bound to an inline Session Chip inside a composer draft. */
export interface SessionMentionRef {
  kind: 'session'
  /** Draft-local token id used inside `[[session:<id>]]`. */
  id: string
  /** Exact raw session id for `get_session` / `read_session_history` / `send_message`. */
  sessionId: string
  /**
   * Target host id from the active composer's perspective: null when on the same computer,
   * or the paired host id when the session lives on another computer.
   */
  hostId: string | null
  /** Client-perspective host id (used by the renderer to open the session). */
  clientHostId?: string | null
  /** Human-readable host name when remote. */
  hostName?: string
  /** Raw host project path (unqualified, e.g. `/Users/dev/kettu`), or empty for no-project. */
  projectPath: string
  /** Friendly project name shown in chips and previews. */
  projectName: string
  /** Session title shown in chips and prompts. */
  title: string
  /** Session status captured when referenced or updated from live store. */
  status?: SessionSummary['status']
}

/** A session reference parsed back from a sent user prompt for thread chip rendering. */
export interface ParsedSessionMention {
  kind: 'session'
  sessionId: string
  hostId: string | null
  hostName?: string
  projectPath: string
  projectName: string
  title: string
  status?: SessionSummary['status']
}

export interface MatchedSessionMentionToken {
  from: number
  to: number
  session: SessionMentionRef
  label: string
}

/** What a sub-session's reference needs to know of the session it belongs to. */
export interface ParentSessionInfo {
  title: string | null
  /** Belongs to a Bot chat or to a Bot's private work, at any depth, or that cannot be told. */
  private: boolean
}

/** Input candidate representing a known session before regular or Bot grant filtering. */
export interface BotSessionMentionCandidate {
  sessionId: string
  title: string | null
  origin: SessionSummary['origin']
  parentId?: string | null
  /**
   * The session a sub-session belongs to, from `resolveParentSession`. Without it a sub-session
   * cannot be referenced.
   */
  parent?: ParentSessionInfo | null
  agentId?: AgentId
  status: SessionSummary['status']
  attention?: SessionSummary['attention']
  permissionCount?: number
  archivedAt: number | null
  scratch: boolean
  prepared?: boolean
  missing?: boolean
  updatedAt: number
  /** Client-perspective host id (null for this computer, paired hostId otherwise). */
  clientHostId: string | null
  /** Raw host path of the session's project directory (unqualified). */
  projectPath: string
  /** Raw host path of the owning project when `projectPath` is an additional source folder. */
  projectOwnerPath?: string | null
  /** Friendly display name of the project; falls back to the path basename. */
  projectName?: string | null
  /** Human-readable host name when remote. */
  hostName?: string | null
  /** True when the remote computer hosting this session is currently offline. */
  offline?: boolean
  /** Visibility of a `bot_work` session (`bot_private` or `project`). */
  botWorkVisibility?: BotWorkVisibility | null
  /** OS platform of `clientHostId` for path normalization. */
  platform: Platform
}

/** Unified session row displayed in the `@` menu for both regular chats and Bot chats. */
export interface GrantedBotSessionRow {
  sessionId: string
  title: string
  /** Host id from the active composer's perspective (null when local). */
  hostId: string | null
  /** Client-perspective host id (null when local to this window). */
  clientHostId: string | null
  hostName: string | null
  projectPath: string
  projectName: string
  agentId?: AgentId
  status: SessionSummary['status']
  running: boolean
  needsApproval: boolean
  archived?: boolean
  offline?: boolean
  scratch?: boolean
  /** Set on an ordinary sub-session: its parent's title, empty when the parent has none. */
  parentTitle?: string
  updatedAt: number
  grantLevel: BotGrantLevel
}

/** Regular-session row (same shape as `GrantedBotSessionRow`, with `thisProject` flag). */
export interface MentionableSessionRow extends GrantedBotSessionRow {
  isThisProject: boolean
}

export type SessionBrowseScope = 'project' | 'all'

export interface FilterGrantedBotSessionsOptions {
  grants: readonly BotGrant[]
  temporaryGrants?: readonly BotTemporaryGrant[]
  /** Host where the Bot lives (null for a local Bot, paired hostId for a remote Bot). */
  botHomeHostId: string | null
  /** This window's own host id (needed when a remote Bot has a grant pointing back to this computer). */
  selfHostId?: string | null
  /** Current chat session id to exclude if present. */
  excludeSessionId?: string | null
  /** Optional free-text filter typed after `@`. */
  query?: string
  /** Maximum rows returned; defaults to 12. */
  limit?: number
  /** Fallback title when a session has no title yet. */
  untitledLabel?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Type guard for persisted composer draft `SessionMentionRef` items. */
export function isSessionMentionRef(value: unknown): value is SessionMentionRef {
  return (
    isRecord(value) &&
    value.kind === 'session' &&
    typeof value.id === 'string' &&
    SESSION_TOKEN_ID_RE.test(value.id) &&
    typeof value.sessionId === 'string' &&
    value.sessionId.trim().length > 0 &&
    (value.hostId === null || typeof value.hostId === 'string') &&
    (value.clientHostId === undefined ||
      value.clientHostId === null ||
      typeof value.clientHostId === 'string') &&
    (value.hostName === undefined || typeof value.hostName === 'string') &&
    typeof value.projectPath === 'string' &&
    typeof value.projectName === 'string' &&
    typeof value.title === 'string' &&
    (value.status === undefined || typeof value.status === 'string')
  )
}

/** The inline editor token for a referenced project session. */
export function sessionMentionToken(id: string): string {
  return `[[session:${id}]]`
}

/** Finds every resolved inline session chip token in `text`, in order. */
export function findSessionMentionTokens(
  text: string,
  resolve: (id: string) => SessionMentionRef | null,
): MatchedSessionMentionToken[] {
  if (!text.includes('[[session:')) return []
  const matches: MatchedSessionMentionToken[] = []
  SESSION_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(SESSION_TOKEN_RE)) {
    const id = match[1]!
    const session = resolve(id)
    if (!session) continue
    matches.push({
      from: match.index,
      to: match.index + match[0].length,
      session,
      label: singleLineText(session.title) || session.sessionId,
    })
  }
  return matches
}

/** Deduplicated list of `SessionMentionRef` items referenced in `text`, in order of appearance. */
export function referencedSessionMentions(
  text: string,
  refs: readonly SessionMentionRef[],
): SessionMentionRef[] {
  if (refs.length === 0 || !text.includes('[[session:')) return []
  const byId = new Map(refs.map((ref) => [ref.id, ref]))
  const seenSessions = new Set<string>()
  const out: SessionMentionRef[] = []
  SESSION_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(SESSION_TOKEN_RE)) {
    const ref = byId.get(match[1]!)
    if (!ref || seenSessions.has(ref.sessionId)) continue
    seenSessions.add(ref.sessionId)
    out.push(ref)
  }
  return out
}

function singleLineText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function sanitizeCodeValue(raw: string): string {
  return singleLineText(raw).replace(/`/g, "'")
}

function escapeLinkLabel(raw: string): string {
  const clean = singleLineText(raw) || 'Untitled session'
  return clean.replace(/([[\]\\])/g, '\\$1')
}

function unescapeLinkLabel(label: string): string {
  return label.replace(/\\([[\]\\])/g, '$1')
}

function inferProjectName(projectPath: string): string {
  const platform: Platform = /^[A-Za-z]:[\\/]|^\\\\/.test(projectPath) ? 'win32' : 'linux'
  return botProjectBasename(projectPath, platform) || projectPath
}

function formatSessionMentionLine(ref: SessionMentionRef): string {
  const title = escapeLinkLabel(ref.title)
  const sessionId = sanitizeCodeValue(rawSessionId(ref.sessionId))
  const project = sanitizeCodeValue(ref.projectPath) || 'none'
  const encodedId = encodeURIComponent(sessionId)
  const hostPart = ref.hostId !== null ? `, \`host\`: \`${sanitizeCodeValue(ref.hostId)}\`` : ''
  const hostNamePart =
    ref.hostId !== null && ref.hostName && singleLineText(ref.hostName)
      ? `, \`hostName\`: \`${sanitizeCodeValue(ref.hostName)}\``
      : ''
  const statusPart = ref.status ? `, \`status\`: \`${sanitizeCodeValue(ref.status)}\`` : ''
  return `- [${title}](kettu://session/${encodedId}) (\`sessionId\`: \`${sessionId}\`, \`project\`: \`${project}\`${hostPart}${hostNamePart}${statusPart})`
}

/**
 * Expands inline `[[session:<id>]]` chips into readable inline titles and appends a structured
 * reference block carrying exact `sessionId`, `projectPath`, optional remote `hostId`, and
 * `status` so agents can call `get_session`, `read_session_history`, or `send_message` directly.
 * Pass `omitSessionIds` to drop references whose sessions have been deleted.
 */
export function serializeSessionMentionsPrompt(
  text: string,
  refs: readonly SessionMentionRef[],
  options?: { omitSessionIds?: ReadonlySet<string> },
): string {
  if (refs.length === 0 || !text.includes('[[session:')) return text
  const omitted = options?.omitSessionIds
  const byId = new Map(refs.map((ref) => [ref.id, ref]))
  const tokens = findSessionMentionTokens(text, (id) => byId.get(id) ?? null)
  if (tokens.length === 0) return text

  let cursor = 0
  let body = ''
  const unique: SessionMentionRef[] = []
  const seenSessions = new Set<string>()
  for (const token of tokens) {
    body += text.slice(cursor, token.from)
    if (omitted?.has(token.session.sessionId)) {
      cursor = token.to
      continue
    }
    body += `"${token.label}"`
    cursor = token.to
    if (!seenSessions.has(token.session.sessionId)) {
      seenSessions.add(token.session.sessionId)
      unique.push(token.session)
    }
  }
  body += text.slice(cursor)

  const trimmedBody = body.replace(/[ \t]{2,}/g, ' ').trimEnd()
  if (unique.length === 0) return trimmedBody
  const block = [GENERAL_HEADER, ...unique.map(formatSessionMentionLine)].join('\n')
  return trimmedBody.trim().length > 0 ? `${trimmedBody}\n\n${block}` : block
}

export interface ParsedSessionMentionsPrompt {
  text: string
  sessions: ParsedSessionMention[]
}

/**
 * Splits a prompt produced by `serializeSessionMentionsPrompt` back into the user's message text
 * and structured session references for clean thread chip rendering. Accepts both the current
 * general header and the legacy `Referenced project session(s)` headers.
 */
export function splitSessionMentionsPrompt(text: string): ParsedSessionMentionsPrompt | null {
  const normalized = text.replace(/\r\n/g, '\n')
  const trimmedEnd = normalized.trimEnd()
  const lines = trimmedEnd.split('\n')

  let headerIndex = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (KNOWN_HEADERS.has(line)) {
      headerIndex = i
      break
    }
  }
  if (headerIndex < 0) return null
  if (headerIndex > 0 && lines[headerIndex - 1] !== '') return null

  const itemLines = lines.slice(headerIndex + 1)
  if (itemLines.length === 0) return null

  const sessions: ParsedSessionMention[] = []
  const seen = new Set<string>()
  for (const line of itemLines) {
    const match = SESSION_LINE_RE.exec(line)
    if (!match) return null
    const [, rawTitle, encodedId, sessionId, projectPath, hostId, hostName, status] = match
    let decodedId: string
    try {
      decodedId = decodeURIComponent(encodedId!)
    } catch {
      return null
    }
    if (decodedId !== sessionId) return null
    if (seen.has(sessionId!)) continue
    seen.add(sessionId!)
    sessions.push({
      kind: 'session',
      sessionId: sessionId!,
      hostId: hostId ?? null,
      ...(hostName ? { hostName } : {}),
      projectPath: projectPath!,
      projectName: inferProjectName(projectPath!),
      title: unescapeLinkLabel(rawTitle!),
      ...(status ? { status: status as SessionSummary['status'] } : {}),
    })
  }
  if (sessions.length === 0) return null

  const body = headerIndex === 0 ? '' : lines.slice(0, headerIndex).join('\n').trimEnd()
  return { text: body, sessions }
}

/** The two host ids needed to translate between this window's and a composer host's perspective. */
export interface ComposerHostPerspective {
  /** Client-perspective id of the host the composer's session or Bot lives on (null for this computer). */
  composerHostId: string | null
  /** This computer's host id as paired hosts know it, or null while it is unknown. */
  selfHostId: string | null
}

/**
 * Translates a client-perspective host id into the composer host's own perspective, where `null`
 * means that host itself. Returns `undefined` when this computer's identity there is unknown, in
 * which case the session must not be referenced.
 */
export function toComposerHostId(
  clientHostId: string | null,
  { composerHostId, selfHostId }: ComposerHostPerspective,
): string | null | undefined {
  return resolveRemoteDispatchTargetHostId({
    originHostId: composerHostId,
    targetHostId: clientHostId,
    selfHostId,
  })
}

/** Inverse of `toComposerHostId`: a host id written on the composer's host, as this window names it. */
export function toClientHostId(
  hostId: string | null,
  { composerHostId, selfHostId }: ComposerHostPerspective,
): string | null {
  return resolveDelegatedTargetHostId({
    originHostId: composerHostId,
    recordedTargetHostId: hostId,
    selfHostId,
  })
}

/**
 * Re-expresses a draft's references for a composer on another host. A reference that host cannot
 * address turns into its plain quoted title instead of naming the wrong computer.
 */
export function rebaseSessionMentions(
  text: string,
  refs: readonly SessionMentionRef[],
  from: ComposerHostPerspective,
  to: ComposerHostPerspective,
): { text: string; refs: SessionMentionRef[] } {
  const kept: SessionMentionRef[] = []
  let next = text
  for (const ref of refs) {
    const clientHostId =
      ref.clientHostId !== undefined ? ref.clientHostId : toClientHostId(ref.hostId, from)
    const hostId = toComposerHostId(clientHostId, to)
    if (hostId === undefined) {
      next = next.replaceAll(sessionMentionToken(ref.id), () => sessionMentionMarker(ref))
    } else {
      kept.push({ ...ref, hostId, clientHostId })
    }
  }
  return { text: next, refs: kept }
}

/** References taken out of a draft, with where their tokens stood in the text that was left. */
export interface WithheldSessionMentions {
  text: string
  /** In the order of the text; `at` is an offset into `text`. */
  tokens: { at: number; ref: SessionMentionRef }[]
}

/**
 * Takes the tokens of the references `withhold` names out of `text`, leaving everything else as it
 * was. `withheld` is null when there was none.
 */
export function withholdSessionMentions(
  text: string,
  refs: readonly SessionMentionRef[],
  withhold: (ref: SessionMentionRef) => boolean,
): { text: string; refs: SessionMentionRef[]; withheld: WithheldSessionMentions | null } {
  const taken = new Map(refs.filter(withhold).map((ref) => [ref.id, ref]))
  const matches = findSessionMentionTokens(text, (id) => taken.get(id) ?? null)
  const kept = refs.filter((ref) => !taken.has(ref.id))
  if (matches.length === 0) return { text, refs: kept, withheld: null }
  const tokens: WithheldSessionMentions['tokens'] = []
  let left = ''
  let cursor = 0
  for (const match of matches) {
    left += text.slice(cursor, match.from)
    cursor = match.to
    tokens.push({ at: left.length, ref: match.session })
  }
  left += text.slice(cursor)
  return { text: left, refs: kept, withheld: { text: left, tokens } }
}

/**
 * Puts withheld references back into `text`, which may have been edited since: each returns to its
 * place in the unchanged parts, or to the end of the edited part. A text the user emptied gets none.
 */
export function restoreWithheldSessionMentions(
  text: string,
  refs: readonly SessionMentionRef[],
  withheld: WithheldSessionMentions,
): { text: string; refs: SessionMentionRef[] } {
  const before = withheld.text
  if (!text.trim() && before.trim()) return { text, refs: [...refs] }
  const shorter = Math.min(before.length, text.length)
  let start = 0
  while (start < shorter && before[start] === text[start]) start++
  let end = 0
  while (end < shorter - start && before[before.length - 1 - end] === text[text.length - 1 - end]) {
    end++
  }
  let restored = ''
  let cursor = 0
  for (const { at, ref } of withheld.tokens) {
    const place = at <= start ? at : text.length - Math.min(end, before.length - at)
    restored += text.slice(cursor, place) + sessionMentionToken(ref.id)
    cursor = place
  }
  const known = new Set(refs.map((ref) => ref.id))
  const returned = new Map(withheld.tokens.map(({ ref }) => [ref.id, ref]))
  return {
    text: restored + text.slice(cursor),
    refs: [...refs, ...[...returned.values()].filter((ref) => !known.has(ref.id))],
  }
}

/** The quoted title a reference's token becomes in the sent text. */
function sessionMentionMarker(ref: SessionMentionRef): string {
  return `"${singleLineText(ref.title) || ref.sessionId}"`
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export interface RestoredSessionMentions {
  text: string
  refs: SessionMentionRef[]
  /** The items of `refs` whose title was not found in the text, so no token stands for them. */
  unplaced: SessionMentionRef[]
}

/**
 * Restores inline `[[session:<id>]]` tokens in `text` from a parsed `splitSessionMentionsPrompt`
 * result by matching each referenced session's quoted inline title (`"Title"`), longest first,
 * so sent threads render inline chips and edit-and-resend / queue-edit restore editable chips.
 * Each session takes one occurrence of its title, in order, so sessions with equal titles all keep
 * their own chip and further occurrences stay text. `perspective` is that of the message's session.
 */
export function restoreSessionMentionTokens(
  text: string,
  sessions: readonly ParsedSessionMention[],
  perspective: ComposerHostPerspective,
  idPrefix = 'rs',
): RestoredSessionMentions {
  if (sessions.length === 0) return { text, refs: [], unplaced: [] }
  const refs: SessionMentionRef[] = sessions.map((item, index) => ({
    kind: 'session',
    id: `${idPrefix}${index}`,
    sessionId: item.sessionId,
    hostId: item.hostId,
    clientHostId: toClientHostId(item.hostId, perspective),
    ...(item.hostName ? { hostName: item.hostName } : {}),
    projectPath: item.projectPath === 'none' ? '' : item.projectPath,
    projectName: item.projectPath === 'none' ? '' : item.projectName,
    title: item.title,
    ...(item.status ? { status: item.status } : {}),
  }))

  if (!text) {
    return { text, refs, unplaced: [...refs] }
  }

  const waiting = new Map<string, SessionMentionRef[]>()
  for (const ref of refs) {
    const marker = sessionMentionMarker(ref)
    const sameTitle = waiting.get(marker)
    if (sameTitle) sameTitle.push(ref)
    else waiting.set(marker, [ref])
  }
  const patterns = [...waiting.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp)

  const restored = text.replace(new RegExp(patterns.join('|'), 'g'), (hit) => {
    const ref = waiting.get(hit)?.shift()
    return ref ? sessionMentionToken(ref.id) : hit
  })

  const unplaced = new Set([...waiting.values()].flat())
  return { text: restored, refs, unplaced: refs.filter((ref) => unplaced.has(ref)) }
}

/** Puts references without a place in the text after it, so an editable draft keeps them all. */
export function appendSessionMentionTokens(
  text: string,
  refs: readonly SessionMentionRef[],
): string {
  if (refs.length === 0) return text
  const tokens = refs.map((ref) => sessionMentionToken(ref.id)).join(' ')
  return text.trim() ? `${text}\n\n${tokens}` : tokens
}

function highestGrantForSession(
  grants: readonly BotGrant[],
  temporaryGrants: readonly BotTemporaryGrant[],
  hostId: string | null,
  candidate: Pick<BotSessionMentionCandidate, 'projectPath' | 'projectOwnerPath' | 'platform'>,
): BotGrantLevel | null {
  const checks: { path: string; source: 'project' | 'extra_folder' }[] = [
    { path: candidate.projectPath, source: 'project' },
    { path: candidate.projectPath, source: 'extra_folder' },
  ]
  if (candidate.projectOwnerPath && candidate.projectOwnerPath !== candidate.projectPath) {
    checks.push({ path: candidate.projectOwnerPath, source: 'project' })
  }
  let best: BotGrantLevel | null = null
  for (const check of checks) {
    const level = grantLevelForTarget(
      grants,
      temporaryGrants,
      { hostId, path: check.path, source: check.source },
      candidate.platform,
    )
    if (level !== null && (best === null || grantLevelRank(level) > grantLevelRank(best))) {
      best = level
    }
  }
  return best
}

function sessionPriority(row: Pick<GrantedBotSessionRow, 'needsApproval' | 'running'>): number {
  if (row.needsApproval) return 0
  if (row.running) return 1
  return 2
}

function compareSessionRows(a: GrantedBotSessionRow, b: GrantedBotSessionRow): number {
  const pa = sessionPriority(a)
  const pb = sessionPriority(b)
  if (pa !== pb) return pa - pb
  return b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId)
}

function normalizeProjectKey(rawPath: string, platform: Platform): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  const sepNormalized =
    platform === 'win32' ? trimmed.replace(/\//g, '\\') : trimmed.replace(/\\/g, '/')
  const stripped = sepNormalized.replace(/[\\/]+$/, '')
  return platform === 'win32' ? stripped.toLowerCase() : stripped
}

/**
 * Checks whether a session candidate matches the composer's current project (same host and
 * normalized owner/project path). Returns false when the composer has no project.
 */
export function isSameSessionProject(
  candidate: Pick<
    BotSessionMentionCandidate,
    'clientHostId' | 'projectPath' | 'projectOwnerPath' | 'platform' | 'scratch'
  >,
  currentHostId: string | null,
  currentProjectPath: string | null,
  currentProjectPlatform: Platform = candidate.platform,
): boolean {
  if (!currentProjectPath || candidate.scratch) return false
  if (candidate.clientHostId !== currentHostId) return false
  const targetKey = normalizeProjectKey(currentProjectPath, currentProjectPlatform)
  if (!targetKey) return false
  const ownerKey = candidate.projectOwnerPath
    ? normalizeProjectKey(candidate.projectOwnerPath, candidate.platform)
    : ''
  const pathKey = normalizeProjectKey(candidate.projectPath, candidate.platform)
  return targetKey === ownerKey || targetKey === pathKey
}

/**
 * The parent of a sub-session, with whether the sub-session is part of what a Bot keeps to itself.
 * A Bot's sessions start ordinary sub-sessions, so their own origin does not tell. An ancestor
 * `lookup` does not know counts as private. Null for a session without a parent.
 */
export function resolveParentSession<
  T extends Pick<SessionSummary, 'title' | 'parentId' | 'origin'>,
>(
  session: Pick<SessionSummary, 'parentId'>,
  lookup: (sessionId: string) => T | undefined,
  isProjectWork: (work: T) => boolean,
): ParentSessionInfo | null {
  if (session.parentId === null) return null
  const parent = lookup(session.parentId)
  const title = parent?.title ?? null
  const seen = new Set<string>()
  let id: string | null = session.parentId
  while (id !== null) {
    const ancestor: T | undefined = seen.has(id) ? undefined : lookup(id)
    if (!ancestor || ancestor.origin === 'bot_main') return { title, private: true }
    // Work shown in its project can be referenced itself, whatever chat it was given from.
    if (ancestor.origin === 'bot_work') return { title, private: !isProjectWork(ancestor) }
    seen.add(id)
    id = ancestor.parentId
  }
  return { title, private: false }
}

function subSessionFields(
  candidate: Pick<BotSessionMentionCandidate, 'origin' | 'parentId' | 'parent'>,
): Pick<GrantedBotSessionRow, 'parentTitle'> {
  if (candidate.origin !== 'user' || !candidate.parentId) return {}
  return { parentTitle: singleLineText(candidate.parent?.title ?? '') }
}

/**
 * Whether a candidate is eligible to be referenced from a regular (non-Bot) composer: the user's
 * own sessions and their sub-sessions (including no-project ones) and Bot work sessions shown in a
 * project. Excludes current session, sub-agents, Bot main chats, Bot-private work and the
 * sub-sessions of both, routines, tasks, prepared/missing sessions, and archived sessions unless
 * `includeArchived` is true.
 */
export function isMentionableRegularCandidate(
  candidate: BotSessionMentionCandidate,
  options: { excludeSessionId?: string | null; includeArchived?: boolean } = {},
): boolean {
  if (candidate.prepared || candidate.missing) return false
  if (options.excludeSessionId && candidate.sessionId === options.excludeSessionId) return false
  if (candidate.archivedAt !== null && !options.includeArchived) return false
  if (candidate.origin === 'user') {
    return !candidate.parentId || candidate.parent?.private === false
  }
  if (candidate.origin === 'bot_work' && candidate.botWorkVisibility === 'project') {
    return true
  }
  return false
}

export interface FilterMentionableSessionsOptions {
  /** Current chat session id to exclude if present. */
  excludeSessionId?: string | null
  /** Host id of the active composer (null for this computer). */
  currentHostId?: string | null
  /** This computer's host id as paired hosts know it; without it a remote composer lists no local session. */
  selfHostId?: string | null
  /** Raw host path of the active composer's project, or null for New session with no project. */
  currentProjectPath?: string | null
  /** Platform of `currentHostId` for path normalization. */
  currentProjectPlatform?: Platform
  /** Whether archived sessions should be included. Defaults to false. */
  includeArchived?: boolean
  /** Optional free-text filter matched against session title and project name. */
  query?: string
  /** Sessions their host found for `query`, which it matches on more than is read here. */
  matchedIds?: ReadonlySet<string>
  /** Fallback title when a session has no title yet. */
  untitledLabel?: string
  /** Fallback project label for no-project sessions. */
  noProjectLabel?: string
}

export interface FilteredMentionableSessions {
  /** Sessions in the current project, sorted needs approval -> running -> most recent. */
  thisProject: MentionableSessionRow[]
  /** Sessions in other projects or on paired computers, sorted the same way. */
  other: MentionableSessionRow[]
  /** Combined list with `thisProject` first, then `other`. */
  all: MentionableSessionRow[]
}

/**
 * Filters and groups sessions for regular chats (and New session page) with the same row model
 * used by Bot chats. Keeps offline-computer rows with `offline: true` so the menu can display
 * them greyed out and non-selectable with an offline tooltip.
 */
export function filterMentionableSessions(
  candidates: readonly BotSessionMentionCandidate[],
  options: FilterMentionableSessionsOptions = {},
): FilteredMentionableSessions {
  const {
    excludeSessionId = null,
    currentHostId = null,
    selfHostId = null,
    currentProjectPath = null,
    currentProjectPlatform = 'linux',
    includeArchived = false,
    query = '',
    matchedIds,
    untitledLabel = 'Untitled session',
    noProjectLabel = 'No project',
  } = options

  const needle = query.trim().toLowerCase()
  const thisProject: MentionableSessionRow[] = []
  const other: MentionableSessionRow[] = []

  for (const candidate of candidates) {
    if (!isMentionableRegularCandidate(candidate, { excludeSessionId, includeArchived })) continue
    const hostId = toComposerHostId(candidate.clientHostId, {
      composerHostId: currentHostId,
      selfHostId,
    })
    if (hostId === undefined) continue

    const rawPath = candidate.projectPath.trim()
    const title = singleLineText(candidate.title ?? '') || untitledLabel
    const projectName = candidate.scratch
      ? noProjectLabel
      : singleLineText(candidate.projectName ?? '') ||
        (rawPath ? botProjectBasename(rawPath, candidate.platform) : '') ||
        noProjectLabel
    const hostName = candidate.hostName ? singleLineText(candidate.hostName) || null : null

    if (needle !== '' && !matchedIds?.has(candidate.sessionId)) {
      const hay = `${title}\n${projectName}`.toLowerCase()
      if (!hay.includes(needle)) continue
    }

    const isThisProject = isSameSessionProject(
      candidate,
      currentHostId,
      currentProjectPath,
      currentProjectPlatform,
    )
    const offline = Boolean(candidate.offline)
    const running = !offline && (candidate.status === 'running' || candidate.status === 'starting')
    const needsApproval =
      !offline && ((candidate.permissionCount ?? 0) > 0 || candidate.attention === 'permission')

    const row: MentionableSessionRow = {
      sessionId: candidate.sessionId,
      title,
      hostId,
      clientHostId: candidate.clientHostId,
      hostName,
      projectPath: candidate.scratch ? '' : rawPath,
      projectName,
      ...(candidate.agentId ? { agentId: candidate.agentId } : {}),
      status: candidate.status,
      running,
      needsApproval,
      archived: candidate.archivedAt !== null,
      offline,
      scratch: candidate.scratch,
      ...subSessionFields(candidate),
      updatedAt: candidate.updatedAt,
      grantLevel: 'full',
      isThisProject,
    }
    if (isThisProject) thisProject.push(row)
    else other.push(row)
  }

  thisProject.sort(compareSessionRows)
  other.sort(compareSessionRows)
  return { thisProject, other, all: [...thisProject, ...other] }
}

/**
 * Checks whether a single candidate session is granted to a Bot (used by sidebar drag and context
 * menu so all three reference entry points share the exact same grant check).
 */
export function botGrantForSessionCandidate(
  candidate: BotSessionMentionCandidate,
  options: {
    grants: readonly BotGrant[]
    temporaryGrants?: readonly BotTemporaryGrant[]
    botHomeHostId: string | null
    selfHostId?: string | null
  },
): { hostId: string | null; grantLevel: BotGrantLevel } | null {
  const { grants, temporaryGrants = [], botHomeHostId, selfHostId = null } = options
  if (candidate.origin !== 'user') return null
  if (candidate.scratch || candidate.prepared || candidate.missing) return null
  const rawPath = candidate.projectPath.trim()
  if (!rawPath) return null
  const botHostId = toComposerHostId(candidate.clientHostId, {
    composerHostId: botHomeHostId,
    selfHostId,
  })
  if (botHostId === undefined) return null
  const grantLevel = highestGrantForSession(grants, temporaryGrants, botHostId, {
    projectPath: rawPath,
    projectOwnerPath: candidate.projectOwnerPath,
    platform: candidate.platform,
  })
  return grantLevel !== null ? { hostId: botHostId, grantLevel } : null
}

/**
 * Filters known sessions to ONLY active/recent unarchived user sessions inside projects or folders
 * granted to this Bot, matching optional search text and sorted needs approval -> running ->
 * most recent.
 */
export function filterGrantedBotSessions(
  candidates: readonly BotSessionMentionCandidate[],
  options: FilterGrantedBotSessionsOptions,
): GrantedBotSessionRow[] {
  const {
    grants,
    temporaryGrants = [],
    botHomeHostId,
    selfHostId = null,
    excludeSessionId = null,
    query = '',
    limit = 12,
    untitledLabel = 'Untitled session',
  } = options
  if (grants.length === 0 && temporaryGrants.length === 0) return []

  const needle = query.trim().toLowerCase()
  const matched: GrantedBotSessionRow[] = []

  for (const candidate of candidates) {
    if (candidate.origin !== 'user') continue
    if (candidate.archivedAt !== null) continue
    if (candidate.scratch || candidate.prepared || candidate.missing) continue
    if (excludeSessionId && candidate.sessionId === excludeSessionId) continue
    const rawPath = candidate.projectPath.trim()
    if (!rawPath) continue

    const botHostId = toComposerHostId(candidate.clientHostId, {
      composerHostId: botHomeHostId,
      selfHostId,
    })
    if (botHostId === undefined) continue

    const grantLevel = highestGrantForSession(grants, temporaryGrants, botHostId, {
      projectPath: rawPath,
      projectOwnerPath: candidate.projectOwnerPath,
      platform: candidate.platform,
    })
    if (grantLevel === null) continue

    const title = singleLineText(candidate.title ?? '') || untitledLabel
    const projectName =
      singleLineText(candidate.projectName ?? '') ||
      botProjectBasename(rawPath, candidate.platform) ||
      rawPath
    const hostName = candidate.hostName ? singleLineText(candidate.hostName) || null : null

    if (needle !== '') {
      const hay =
        `${title}\n${projectName}\n${rawPath}\n${hostName ?? ''}\n${candidate.sessionId}`.toLowerCase()
      if (!hay.includes(needle)) continue
    }

    const offline = Boolean(candidate.offline)
    const running = !offline && (candidate.status === 'running' || candidate.status === 'starting')
    const needsApproval =
      !offline && ((candidate.permissionCount ?? 0) > 0 || candidate.attention === 'permission')

    matched.push({
      sessionId: candidate.sessionId,
      title,
      hostId: botHostId,
      clientHostId: candidate.clientHostId,
      hostName,
      projectPath: rawPath,
      projectName,
      ...(candidate.agentId ? { agentId: candidate.agentId } : {}),
      status: candidate.status,
      running,
      needsApproval,
      archived: false,
      offline,
      scratch: false,
      ...subSessionFields(candidate),
      updatedAt: candidate.updatedAt,
      grantLevel,
    })
  }

  matched.sort(compareSessionRows)
  return matched.slice(0, Math.max(0, limit))
}
