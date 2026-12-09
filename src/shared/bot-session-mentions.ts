// Project session references mentioned from a Bot chat's `@` menu:
// permission-scoped filtering against the Bot's grants, inline `[[session:<id>]]` token parsing,
// and structured prompt serialization/parsing so Bots receive exact `sessionId` / `projectPath` /
// `hostId` context for `get_session`, `read_session_history`, and `send_message`.

import { grantLevelForTarget, grantLevelRank } from './bot-grants'
import {
  botProjectBasename,
  type BotGrant,
  type BotGrantLevel,
  type BotTemporaryGrant,
} from './bots'
import type { Platform } from './platform'
import type { SessionSummary } from './agent-host'

/** Maximum number of distinct project sessions referenced in a single message. */
export const SESSION_MENTION_LIMIT = 12

/** Inline token syntax representing a referenced project session inside the composer editor. */
const SESSION_TOKEN_RE = /\[\[session:([A-Za-z0-9_-]+)\]\]/g
const SESSION_TOKEN_ID_RE = /^[A-Za-z0-9_-]+$/

const SINGLE_HEADER =
  'Referenced project session (use `get_session`, `read_session_history`, or `send_message` with exact `id`):'
const PLURAL_HEADER =
  'Referenced project sessions (use `get_session`, `read_session_history`, or `send_message` with exact `id`):'

const SESSION_LINE_RE =
  /^- \[(.+)\]\(kettu:\/\/session\/([^)\s]+)\) \(`sessionId`: `([^`\r\n]+)`, `project`: `([^`\r\n]+)`(?:, `host`: `([^`\r\n]+)`)?(?:, `hostName`: `([^`\r\n]+)`)?\)$/

/** A project session bound to an inline Session Chip inside a Bot composer draft. */
export interface SessionMentionRef {
  kind: 'session'
  /** Draft-local token id used inside `[[session:<id>]]`. */
  id: string
  /** Exact raw session id for `get_session` / `read_session_history` / `send_message`. */
  sessionId: string
  /**
   * Target host id from the Bot's perspective: null when on the Bot's own computer,
   * or the paired host id when the session lives on another computer.
   */
  hostId: string | null
  /** Client-perspective host id (used by the renderer to open the session). */
  clientHostId?: string | null
  /** Human-readable host name when remote. */
  hostName?: string
  /** Raw host project path (unqualified, e.g. `/Users/dev/kettu`). */
  projectPath: string
  /** Friendly project name shown in chips and previews. */
  projectName: string
  /** Session title shown in chips and prompts. */
  title: string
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
}

export interface MatchedSessionMentionToken {
  from: number
  to: number
  session: SessionMentionRef
  label: string
}

/** Input candidate representing a known session before Bot grant filtering. */
export interface BotSessionMentionCandidate {
  sessionId: string
  title: string | null
  origin: SessionSummary['origin']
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
  /** OS platform of `clientHostId` for path normalization. */
  platform: Platform
}

/** A granted project session row displayed in a Bot chat's `@` menu. */
export interface GrantedBotSessionRow {
  sessionId: string
  title: string
  /** Host id from the Bot's perspective (null when local to the Bot). */
  hostId: string | null
  /** Client-perspective host id (null when local to this window). */
  clientHostId: string | null
  hostName: string | null
  projectPath: string
  projectName: string
  status: SessionSummary['status']
  running: boolean
  needsApproval: boolean
  updatedAt: number
  grantLevel: BotGrantLevel
}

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
    value.projectPath.trim().length > 0 &&
    typeof value.projectName === 'string' &&
    typeof value.title === 'string'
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
  const sessionId = sanitizeCodeValue(ref.sessionId)
  const project = sanitizeCodeValue(ref.projectPath)
  const encodedId = encodeURIComponent(sessionId)
  const hostPart = ref.hostId !== null ? `, \`host\`: \`${sanitizeCodeValue(ref.hostId)}\`` : ''
  const hostNamePart =
    ref.hostId !== null && ref.hostName && singleLineText(ref.hostName)
      ? `, \`hostName\`: \`${sanitizeCodeValue(ref.hostName)}\``
      : ''
  return `- [${title}](kettu://session/${encodedId}) (\`sessionId\`: \`${sessionId}\`, \`project\`: \`${project}\`${hostPart}${hostNamePart})`
}

/**
 * Expands inline `[[session:<id>]]` chips into readable inline titles and appends a structured
 * reference block carrying exact `sessionId`, `projectPath`, and optional remote `hostId` so the
 * Bot can call `get_session`, `read_session_history`, or `send_message` directly without guessing.
 */
export function serializeSessionMentionsPrompt(
  text: string,
  refs: readonly SessionMentionRef[],
): string {
  if (refs.length === 0 || !text.includes('[[session:')) return text
  const byId = new Map(refs.map((ref) => [ref.id, ref]))
  const tokens = findSessionMentionTokens(text, (id) => byId.get(id) ?? null)
  if (tokens.length === 0) return text

  let cursor = 0
  let body = ''
  const unique: SessionMentionRef[] = []
  const seenSessions = new Set<string>()
  for (const token of tokens) {
    body += text.slice(cursor, token.from)
    body += `"${token.label}"`
    cursor = token.to
    if (!seenSessions.has(token.session.sessionId)) {
      seenSessions.add(token.session.sessionId)
      unique.push(token.session)
    }
  }
  body += text.slice(cursor)

  const header = unique.length === 1 ? SINGLE_HEADER : PLURAL_HEADER
  const block = [header, ...unique.map(formatSessionMentionLine)].join('\n')
  const trimmedBody = body.trimEnd()
  return trimmedBody.trim().length > 0 ? `${trimmedBody}\n\n${block}` : block
}

export interface ParsedSessionMentionsPrompt {
  text: string
  sessions: ParsedSessionMention[]
}

/**
 * Splits a prompt produced by `serializeSessionMentionsPrompt` back into the user's message text
 * and structured session references for clean thread chip rendering. Returns null when the prompt
 * does not end with a valid referenced-session block.
 */
export function splitSessionMentionsPrompt(text: string): ParsedSessionMentionsPrompt | null {
  const normalized = text.replace(/\r\n/g, '\n')
  const trimmedEnd = normalized.trimEnd()
  const lines = trimmedEnd.split('\n')

  let headerIndex = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (line === SINGLE_HEADER || line === PLURAL_HEADER) {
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
    const [, rawTitle, encodedId, sessionId, projectPath, hostId, hostName] = match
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
    })
  }
  if (sessions.length === 0) return null

  const body = headerIndex === 0 ? '' : lines.slice(0, headerIndex).join('\n').trimEnd()
  return { text: body, sessions }
}

/**
 * Translates a session's client-perspective host id into the Bot's own host perspective so grant
 * checks match how the Bot host stores `bot.grants` (`null` means the Bot's own home machine).
 * Returns `undefined` when the mapping cannot be resolved (e.g. a remote Bot checking a local
 * session before `selfHostId` is known).
 */
export function toBotPerspectiveHostId(
  clientHostId: string | null,
  botHomeHostId: string | null,
  selfHostId?: string | null,
): string | null | undefined {
  if (botHomeHostId === null) return clientHostId
  if (clientHostId === botHomeHostId) return null
  if (clientHostId === null) {
    const trimmedSelf = selfHostId?.trim()
    return trimmedSelf ? trimmedSelf : undefined
  }
  return clientHostId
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

/**
 * Filters known sessions to ONLY active/recent unarchived user sessions inside projects or folders
 * granted to this Bot, matching optional search text and sorted by `updatedAt` descending.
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

    const botHostId = toBotPerspectiveHostId(candidate.clientHostId, botHomeHostId, selfHostId)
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

    const running = candidate.status === 'running' || candidate.status === 'starting'
    const needsApproval =
      (candidate.permissionCount ?? 0) > 0 || candidate.attention === 'permission'

    matched.push({
      sessionId: candidate.sessionId,
      title,
      hostId: botHostId,
      clientHostId: candidate.clientHostId,
      hostName,
      projectPath: rawPath,
      projectName,
      status: candidate.status,
      running,
      needsApproval,
      updatedAt: candidate.updatedAt,
      grantLevel,
    })
  }

  matched.sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))
  return matched.slice(0, Math.max(0, limit))
}
