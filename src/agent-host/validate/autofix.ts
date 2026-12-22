// Checks a pull request a client hands to auto-fix.

import {
  GITHUB_LOGIN,
  GITHUB_PULL_REQUEST_URL,
  githubReferenceOf,
  isRepositoryName,
  type CheckRun,
  type PullRequest,
  type PullRequestAuthor,
  type PullRequestState,
} from '@shared/git'
import { branchFormatProblem } from '@shared/branch-name'
import { invalidParams } from '../errors'
import { fields, string, URL_CHARS, nullableNumber, type Fields, nonNegInt } from './fields'

const PR_STATES = new Set<PullRequestState>(['open', 'draft', 'merged', 'closed'])

const PR_CHECK_STATES = new Set(['none', 'pending', 'passing', 'failing'])

const PR_CHECK_OUTCOMES = new Set(['passed', 'failed', 'pending'])

const PR_REVIEWS = new Set(['approved', 'changes_requested', 'review_required'])

const PR_MERGEABLES = new Set(['clean', 'conflicting', 'blocked', 'unknown'])

function autoFixCheckRun(value: unknown, index: number): CheckRun {
  const o = fields(value)
  const name = string(o, 'name', 256)
  const outcome = o.outcome
  if (typeof outcome !== 'string' || !PR_CHECK_OUTCOMES.has(outcome)) {
    throw invalidParams(`pr.checks.runs[${index}].outcome is invalid`)
  }
  let url: string | null = null
  if (o.url !== null && o.url !== undefined) {
    const rawUrl = string(o, 'url', URL_CHARS)
    url = rawUrl
  }
  return {
    name,
    outcome: outcome as CheckRun['outcome'],
    url,
    startedAt: nullableNumber(o, 'startedAt'),
    completedAt: nullableNumber(o, 'completedAt'),
  }
}

function autoFixAuthor(value: unknown): PullRequestAuthor | null {
  if (value === null || value === undefined) return null
  const o = fields(value)
  const login = string(o, 'login', 128)
  const name = o.name === null || o.name === undefined ? null : string(o, 'name', 256)
  const bot = o.bot
  if (typeof bot !== 'boolean') throw invalidParams('pr.author.bot must be boolean')
  return { login, name, bot }
}

function autoFixBranch(o: Fields, key: 'head' | 'base'): string {
  const value = string(o, key, 256)
  if (value.trim() !== value) throw invalidParams(`pr.${key} must not have leading/trailing space`)
  const problem = branchFormatProblem(value)
  if (problem !== null) {
    throw invalidParams(`pr.${key} is not a valid branch name (${problem})`)
  }
  return value
}

export function autoFixPullRequest(value: unknown): PullRequest {
  const o = fields(value)
  const url = string(o, 'url', URL_CHARS)
  const ref = githubReferenceOf(url)
  if (!GITHUB_PULL_REQUEST_URL.test(url) || ref?.kind !== 'pull') {
    throw invalidParams('pr.url is not a GitHub pull request')
  }
  const owner = string(o, 'owner', 128)
  if (!GITHUB_LOGIN.test(owner)) throw invalidParams('pr.owner is not a GitHub login')
  const repo = string(o, 'repo', 128)
  if (!isRepositoryName(repo)) throw invalidParams('pr.repo is not a GitHub repository name')
  const num = o.number
  if (typeof num !== 'number' || !Number.isSafeInteger(num) || num <= 0) {
    throw invalidParams('pr.number must be a positive integer')
  }
  if (
    ref.owner.toLowerCase() !== owner.toLowerCase() ||
    ref.repo.toLowerCase() !== repo.toLowerCase() ||
    ref.number !== num
  ) {
    throw invalidParams('pr metadata does not match pr.url')
  }
  const state = o.state
  if (typeof state !== 'string' || !PR_STATES.has(state as PullRequestState)) {
    throw invalidParams('pr.state is invalid')
  }
  const title = typeof o.title === 'string' ? o.title.slice(0, 500) : ''
  const head = autoFixBranch(o, 'head')
  const base = autoFixBranch(o, 'base')
  const headOid = o.headOid === undefined || o.headOid === null ? null : string(o, 'headOid', 64)
  if (o.crossRepository !== undefined && typeof o.crossRepository !== 'boolean') {
    throw invalidParams('pr.crossRepository must be boolean')
  }
  const crossRepository = o.crossRepository === undefined ? undefined : o.crossRepository

  const checksObj = fields(o.checks)
  if (typeof checksObj.state !== 'string' || !PR_CHECK_STATES.has(checksObj.state)) {
    throw invalidParams('pr.checks.state is invalid')
  }
  if (checksObj.unknown !== undefined && typeof checksObj.unknown !== 'boolean') {
    throw invalidParams('pr.checks.unknown must be boolean')
  }
  if (!Array.isArray(checksObj.runs) || checksObj.runs.length > 200) {
    throw invalidParams('pr.checks.runs must be an array of at most 200 check runs')
  }
  const review = o.review === null || o.review === undefined ? null : o.review
  if (review !== null && (typeof review !== 'string' || !PR_REVIEWS.has(review))) {
    throw invalidParams('pr.review is invalid')
  }
  if (typeof o.mergeable !== 'string' || !PR_MERGEABLES.has(o.mergeable)) {
    throw invalidParams('pr.mergeable is invalid')
  }

  return {
    url,
    owner,
    repo,
    number: num,
    title,
    state: state as PullRequestState,
    head,
    base,
    headOid,
    ...(crossRepository !== undefined ? { crossRepository } : {}),
    checks: {
      state: checksObj.state as PullRequest['checks']['state'],
      ...(checksObj.unknown === true ? { unknown: true } : {}),
      passed: nonNegInt(checksObj, 'passed'),
      failed: nonNegInt(checksObj, 'failed'),
      pending: nonNegInt(checksObj, 'pending'),
      runs: checksObj.runs.map((run, i) => autoFixCheckRun(run, i)),
    },
    review: review as PullRequest['review'],
    mergeable: o.mergeable as PullRequest['mergeable'],
    updatedAt: nonNegInt(o, 'updatedAt'),
    author: autoFixAuthor(o.author),
    createdAt: nonNegInt(o, 'createdAt'),
    mergedAt: nullableNumber(o, 'mergedAt'),
    closedAt: nullableNumber(o, 'closedAt'),
    additions: nonNegInt(o, 'additions'),
    deletions: nonNegInt(o, 'deletions'),
    changedFiles: nonNegInt(o, 'changedFiles'),
  }
}
