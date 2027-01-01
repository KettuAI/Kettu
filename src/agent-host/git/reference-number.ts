import {
  GITHUB_LOGIN,
  isExactReferenceNumber,
  isRepositoryName,
  type GitHubRepository,
  type RepositoryReferenceItem,
  type RepositoryReferenceSearchResult,
  type RepositoryReferenceUnavailableReason,
} from '@shared/git'
import { LocalizedError } from '../localized-error'
import { failureText, GH_TIMEOUT_MS, type Exec, type ExecResult } from './exec'
import { isOnlyMissingNumberLookup } from './gh'
import { mapRepositoryReferences } from './github'

const EXACT_REFERENCE_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    nameWithOwner
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue { number title url state stateReason updatedAt }
      ... on PullRequest { number title url state isDraft updatedAt }
    }
  }
}`

/** Arguments of `gh api graphql` to read the one issue or pull request `owner/repo#number`. */
export function exactReferenceArgs(owner: string, repo: string, number: string): string[] {
  if (!GITHUB_LOGIN.test(owner) || !isRepositoryName(repo)) {
    throw new LocalizedError({ key: 'git.notRepositoryName', params: { name: `${owner}/${repo}` } })
  }
  if (!isExactReferenceNumber(number)) throw new Error('Not a reference number')
  return [
    'api',
    'graphql',
    '--hostname',
    'github.com',
    '-f',
    `query=${EXACT_REFERENCE_QUERY}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `repo=${repo}`,
    '-F',
    `number=${Number(number)}`,
  ]
}

type GraphError = { type: string; path: string }

function graphErrors(raw: unknown): GraphError[] | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const errors = (raw as { errors?: unknown }).errors
  if (!Array.isArray(errors) || errors.length === 0) return null
  return errors.map((entry) => {
    const err =
      typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {}
    return {
      type: typeof err.type === 'string' ? err.type : '',
      path: Array.isArray(err.path) ? err.path.join('.') : '',
    }
  })
}

function repositoryOf(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null) return undefined
  const data = (raw as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return undefined
  return (data as { repository?: unknown }).repository
}

const RATE_LIMITED = /rate limit|secondary rate|abuse detection|HTTP 429/i
const SIGNED_OUT =
  /\bHTTP 401\b|not logged into|authentication failed|bad credentials|gh auth login/i
const OFFLINE =
  /error connecting to|dial tcp|no such host|could not resolve host|connection refused|connection reset|network is unreachable|i\/o timeout|TLS handshake timeout|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ECONNRESET|ENETUNREACH/i

/**
 * Why an exact lookup failed, read from GitHub's structured errors before gh's words: a limit or
 * a refusal wins over a missing repository, which wins over the status gh printed.
 */
export function classifyExactReferenceFailure(
  result: ExecResult,
  errors: GraphError[] | null,
): RepositoryReferenceUnavailableReason {
  if (result.failure === 'not-found') return 'gh-missing'
  if (result.failure === 'timeout') return 'timeout'
  const types = new Set(errors?.map((error) => error.type))
  if (types.has('RATE_LIMITED')) return 'rate-limited'
  if (types.has('FORBIDDEN')) return 'forbidden'
  if (errors?.some((error) => error.type === 'NOT_FOUND' && error.path === 'repository')) {
    return 'repo-not-found'
  }
  const detail = `${result.stderr}\n${result.message}`
  if (SIGNED_OUT.test(detail)) return 'gh-signed-out'
  if (RATE_LIMITED.test(detail)) return 'rate-limited'
  if (/\bHTTP 403\b/.test(detail)) return 'forbidden'
  if (/\bHTTP 404\b/.test(detail)) return 'repo-not-found'
  if (OFFLINE.test(detail)) return 'network'
  return 'failed'
}

/**
 * Reads the one issue or pull request `owner/repo#number`: ok with it, ok with none when the
 * repository is readable and has no such number, and the reason otherwise. What GitHub returns
 * that cannot be read is a failure, never an absence. Never throws for gh's own failures.
 */
export async function findReferenceNumber(
  exec: Exec,
  owner: string,
  repo: string,
  number: string,
  cwd: string,
): Promise<RepositoryReferenceSearchResult> {
  const result = await exec('gh', exactReferenceArgs(owner, repo, number), {
    cwd,
    timeoutMs: GH_TIMEOUT_MS,
  })
  const unavailable = (
    reason: RepositoryReferenceUnavailableReason,
  ): RepositoryReferenceSearchResult => ({
    kind: 'unavailable',
    reason,
    message: failureText(result),
  })
  if (result.failure !== null) return unavailable(classifyExactReferenceFailure(result, null))
  let raw: unknown
  try {
    raw = JSON.parse(result.stdout)
  } catch {
    return unavailable(result.code === 0 ? 'failed' : classifyExactReferenceFailure(result, null))
  }
  const errors = graphErrors(raw)
  const repository = repositoryOf(raw)
  if ((errors !== null || result.code !== 0) && !isOnlyMissingNumberLookup(raw)) {
    return unavailable(classifyExactReferenceFailure(result, errors))
  }
  if (repository === null) return unavailable('repo-not-found')
  if (typeof repository !== 'object' || repository === undefined) return unavailable('failed')
  const spelled = spellingOf(repository, owner, repo)
  const found = (items: RepositoryReferenceItem[]): RepositoryReferenceSearchResult =>
    spelled ? { kind: 'ok', items, repository: spelled } : { kind: 'ok', items }
  const node = (repository as { issueOrPullRequest?: unknown }).issueOrPullRequest
  if (node === null) return found([])
  if (node === undefined) return unavailable('failed')
  let items
  try {
    items = mapRepositoryReferences(raw, owner, repo)
  } catch {
    return unavailable('failed')
  }
  const wanted = Number(number)
  const item = items.find((entry) => entry.number === wanted)
  return item ? found([item]) : unavailable('failed')
}

/**
 * The repository's name as GitHub spells it, when it is the one asked for in another case. A
 * renamed repository answers with its new name, which is left out so the answer keeps its place.
 */
function spellingOf(repository: object, owner: string, repo: string): GitHubRepository | null {
  const name = (repository as { nameWithOwner?: unknown }).nameWithOwner
  if (typeof name !== 'string' || name.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
    return null
  }
  const slash = name.indexOf('/')
  return { owner: name.slice(0, slash), repo: name.slice(slash + 1) }
}
