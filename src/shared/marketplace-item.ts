// Pure helpers for Marketplace item pages and install sheets: service-named input labels,
// help URL extraction, agent-card selection math, sign-in fact classification, and countdowns.

import type { AgentId } from './agents'
import { specInputs, type McpSpec, type McpValue } from './marketplace'
import { stripTrailingEllipsis } from './marketplace-discover'

type McpInput = Extract<McpValue, { input: true }>

const ACRONYMS = new Set([
  'API',
  'URL',
  'URI',
  'ID',
  'PAT',
  'MCP',
  'HTTP',
  'HTTPS',
  'SSH',
  'DB',
  'SQL',
  'JWT',
  'TLS',
  'SSL',
  'JSON',
  'HTML',
  'CSS',
  'SDK',
  'CLI',
  'ORG',
  'AWS',
  'GCP',
])

const GENERIC_AUTH_NAMES = new Set(['authorization', 'auth', 'x-api-key', 'api-key', 'apikey'])

/**
 * Cleans multi-paragraph item copy (hero descriptions, About prose) so upstream trailing ellipses
 * are removed without discarding paragraph breaks or multi-sentence copy.
 */
export function cleanItemCopy(text: string | null | undefined): string | null {
  const raw = (text ?? '').trim()
  if (!raw) return null
  const paragraphs = raw
    .split(/\n{2,}/)
    .map((paragraph) => stripTrailingEllipsis(paragraph.replace(/[ \t]+/g, ' ').trim()))
    .filter(Boolean)
  return paragraphs.length > 0 ? paragraphs.join('\n\n') : null
}

const FIRST_SENTENCE_END_RE = /(?:[.!?](?=\s|$)|[。！？])/g

/**
 * Extracts the first complete sentence from a multi-line prompt or summary (such as a workflow
 * step prompt), normalizing line breaks first so wrapped YAML lines never cut mid-phrase.
 */
export function firstCompleteSentence(text: string | null | undefined): string | null {
  const normalized = (text ?? '').replace(/\s+/g, ' ').trim()
  if (!normalized) return null
  const cleaned = stripTrailingEllipsis(normalized)
  if (!cleaned) return null
  for (const match of cleaned.matchAll(FIRST_SENTENCE_END_RE)) {
    const end = (match.index ?? 0) + match[0].length
    if (end >= 12) return cleaned.slice(0, end).trim()
  }
  return cleaned
}

/** Strips scheme and trailing slash from a URL for compact inline display (e.g. github.com/login/device). */
export function stripUrlScheme(url: string): string {
  return url
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/+$/, '')
}

/** Extracts just the hostname without scheme or www prefix. */
export function urlHost(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).hostname.replace(/^www\./i, '')
  } catch {
    return null
  }
}

function normalizeWords(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-/.:]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
}

function formatInputPhrase(words: string[]): string {
  return words
    .map((word) => {
      const upper = word.toUpperCase()
      if (ACRONYMS.has(upper)) return upper
      return word.toLowerCase()
    })
    .join(' ')
}

function stripLeadingServiceWords(words: string[], serviceTitle: string): string[] {
  const serviceWords = normalizeWords(serviceTitle).map((w) => w.toLowerCase())
  if (serviceWords.length === 0 || words.length === 0) return words
  // Handle env prefixes that collapse a multi-word / camelCase service name into one token
  // (e.g. `ClickHouse` -> `CLICKHOUSE_HOST`).
  if (serviceWords.length > 1 && words[0]!.toLowerCase() === serviceWords.join('')) {
    return words.slice(1)
  }
  let matched = 0
  while (
    matched < serviceWords.length &&
    matched < words.length &&
    words[matched]!.toLowerCase() === serviceWords[matched]
  ) {
    matched += 1
  }
  return matched === serviceWords.length ? words.slice(matched) : words
}

/**
 * Turns a raw header/env name (such as `CONTEXT7_API_KEY`, `SUPABASE_ACCESS_TOKEN`, or
 * `Authorization`) into a plain service-named label (`Context7 API key`, `Supabase access token`).
 */
export function formatServiceInputLabel(
  serviceTitle: string,
  input: Pick<McpInput, 'name' | 'title' | 'secret'>,
): string {
  const service = serviceTitle.trim()
  const explicitTitle = input.title?.trim()
  if (explicitTitle) {
    const lowerTitle = explicitTitle.toLowerCase()
    const lowerService = service.toLowerCase()
    if (!service || lowerTitle.startsWith(lowerService)) return explicitTitle
    const titleWords = normalizeWords(explicitTitle)
    return `${service} ${formatInputPhrase(titleWords)}`
  }

  const normalizedName = input.name.trim().toLowerCase()
  if (GENERIC_AUTH_NAMES.has(normalizedName)) {
    return service ? `${service} API key` : 'API key'
  }

  const rawWords = normalizeWords(input.name)
  // Strip HTTP header `x-` prefix when naming a header field.
  const withoutX =
    rawWords.length > 1 && rawWords[0]!.toLowerCase() === 'x' ? rawWords.slice(1) : rawWords
  const remainder = service ? stripLeadingServiceWords(withoutX, service) : withoutX
  const phrase = formatInputPhrase(remainder.length > 0 ? remainder : withoutX)
  if (!phrase) return service ? `${service} ${input.secret ? 'API key' : 'value'}` : input.name
  return service ? `${service} ${phrase}` : phrase.charAt(0).toUpperCase() + phrase.slice(1)
}

export interface HelpLink {
  url: string
  host: string
}

const INLINE_HTTPS_RE = /https:\/\/[^\s<>)"'`]+/i

/**
 * Finds the best external link where a user can obtain a key/token: prefers an explicit HTTPS link
 * in the input's description, else falls back to the server's website.
 */
export function extractHelpLink(
  description: string | null | undefined,
  website: string | null | undefined,
): HelpLink | null {
  const match = description?.match(INLINE_HTTPS_RE)?.[0]?.replace(/[.,;:!?]+$/, '')
  const candidate = match || website?.trim() || null
  if (!candidate) return null
  const host = urlHost(candidate)
  if (!host) return null
  return { url: candidate, host }
}

/**
 * Toggles one agent card inside "Who can use it":
 * - `'all'` means every eligible agent is picked (and future agents join automatically).
 * - Unpicking one agent narrows to the remaining eligible agents (never drops below 1 agent).
 * - Re-picking the last remaining unpicked agent returns `'all'`.
 */
export function toggleAgentCardChoice(
  current: 'all' | AgentId[],
  agentId: AgentId,
  eligibleIds: readonly AgentId[],
): 'all' | AgentId[] {
  if (eligibleIds.length === 0) return 'all'
  if (!eligibleIds.includes(agentId)) return current

  if (current === 'all') {
    if (eligibleIds.length <= 1) return 'all'
    return eligibleIds.filter((id) => id !== agentId)
  }

  const validCurrent = current.filter((id) => eligibleIds.includes(id))
  if (validCurrent.includes(agentId)) {
    if (validCurrent.length <= 1) return validCurrent
    return validCurrent.filter((id) => id !== agentId)
  }

  const next = [...validCurrent, agentId]
  return eligibleIds.every((id) => next.includes(id)) ? 'all' : next
}

/** Whether `agentId` is currently picked in an agent-card selection. */
export function isAgentCardPicked(
  choice: 'all' | AgentId[],
  agentId: AgentId,
  eligibleIds: readonly AgentId[],
): boolean {
  if (!eligibleIds.includes(agentId)) return false
  return choice === 'all' || choice.includes(agentId)
}

export interface AgentSelectionSummary {
  allSelected: boolean
  pickedCount: number
  totalCount: number
  excludedNames: string[]
}

/** Summarizes picked vs unpicked eligible agents for the "Who can use it" header and caption. */
export function describeAgentSelection(
  choice: 'all' | AgentId[],
  eligible: readonly { id: AgentId; name: string }[],
): AgentSelectionSummary {
  const totalCount = eligible.length
  if (totalCount === 0) {
    return { allSelected: true, pickedCount: 0, totalCount: 0, excludedNames: [] }
  }
  if (choice === 'all') {
    return { allSelected: true, pickedCount: totalCount, totalCount, excludedNames: [] }
  }
  const pickedSet = new Set(choice)
  const excludedNames = eligible.filter((a) => !pickedSet.has(a.id)).map((a) => a.name)
  const pickedCount = totalCount - excludedNames.length
  return {
    allSelected: excludedNames.length === 0,
    pickedCount,
    totalCount,
    excludedNames,
  }
}

/** Formats remaining milliseconds as `M:SS` for OAuth device-code expiry countdowns. */
export function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}:${seconds.toString().padStart(2, '0')}`
}

export type McpSignInKind =
  'device' | 'browser' | 'key-required' | 'key-optional' | 'values' | 'none'

/** Classifies how an MCP server authenticates or configures credentials for the Facts strip. */
export function classifyMcpSignIn(spec: McpSpec): McpSignInKind {
  if (spec.type === 'http' && spec.oauth) {
    return spec.oauth.flow === 'device' ? 'device' : 'browser'
  }
  const inputs = specInputs(spec)
  if (inputs.length === 0) return 'none'
  const hasSecret = inputs.some((input) => input.secret)
  if (!hasSecret) return 'values'
  const anyRequired = inputs.some((input) => input.required)
  return anyRequired ? 'key-required' : 'key-optional'
}

type McpInputs = ReturnType<typeof specInputs>

/** Servers with many optional values: the ones to ask for at once, besides those they require. */
const MAIN_INPUTS: Readonly<Record<string, readonly string[]>> = {
  'io.github.mongodb-js/mongodb-mcp-server': ['MDB_MCP_CONNECTION_STRING'],
  'io.github.tavily-ai/tavily-mcp': ['TAVILY_API_KEY'],
  'io.github.yuque/yuque-mcp': ['YUQUE_PERSONAL_TOKEN'],
}

/** A server's inputs as its forms show them: `main` at once, `more` under More options. */
export function groupMcpInputs(
  serverId: string,
  spec: McpSpec,
): { main: McpInputs; more: McpInputs } {
  const inputs = specInputs(spec)
  const names = Object.hasOwn(MAIN_INPUTS, serverId) ? MAIN_INPUTS[serverId]! : null
  if (!names) return { main: inputs, more: [] }
  const first = (input: McpInputs[number]) => input.required || names.includes(input.name)
  return { main: inputs.filter(first), more: inputs.filter((input) => !first(input)) }
}

/** Curated MCP server id -> prompt bundle key inside `marketplace.json` (`itemPage.prompts.<key>`). */
const CURATED_MCP_PROMPT_KEYS: Readonly<Record<string, string>> = {
  'io.github.github/github-mcp-server': 'github',
  'app.linear/linear': 'linear',
  'io.github.getsentry/sentry-mcp': 'sentry',
  'com.stripe/mcp': 'stripe',
  'io.github.upstash/context7': 'context7',
  'com.supabase/mcp': 'supabase',
  'com.notion/mcp': 'notion',
  'com.figma.mcp/mcp': 'figma',
  'io.github.microsoft/playwright-mcp': 'playwright',
  'io.github.ChromeDevTools/chrome-devtools-mcp': 'chromeDevtools',
  'com.vercel/vercel-mcp': 'vercel',
  'com.gitlab/mcp': 'gitlab',
  'com.neon/mcp': 'neon',
  'io.prisma/mcp': 'prisma',
  'com.cloudflare.mcp/mcp': 'cloudflare',
  'com.atlassian/atlassian-mcp-server': 'jira',
}

/** Returns the localized prompt bundle key for a curated MCP server, or `null` for generic fallback. */
export function curatedMcpPromptKey(serverId: string): string | null {
  return Object.hasOwn(CURATED_MCP_PROMPT_KEYS, serverId)
    ? CURATED_MCP_PROMPT_KEYS[serverId]!
    : null
}
