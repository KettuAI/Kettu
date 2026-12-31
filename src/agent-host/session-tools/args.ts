// Reading one argument of a tool call.

import { START_MODE_CHARS } from '@shared/agents'
import { longer } from '@shared/artifacts'
import { baseRefProblem, MAX_BASE_REF_LENGTH } from '@shared/branch-name'
import { isBotWorkVisibility, type BotWorkVisibility } from '@shared/bots'
import { isAgentId, type AgentId } from '@shared/thread'
import { folded } from '../artifacts/tools'
import { invalid } from './errors'
import {
  ID_CHARS,
  HOST_CHARS,
  PROJECT_CHARS,
  MAX_START_REPOSITORIES,
  TITLE_CHARS,
  TEXT_CHARS,
  QUERY_CHARS,
  OPTION_CHARS,
  MAX_BATCH_IDS,
} from './limits'

// Arguments, checked as the schemas say.

export type Args = Record<string, unknown>

export function startArgs(input: unknown): Args {
  return args(input, [
    'prompt',
    'attachments',
    'host',
    'project',
    'worktree',
    'repositories',
    'baseBranch',
    'title',
    'agent',
    'model',
    'effort',
    'service_tier',
    'mode',
    'role',
    'report',
    'detach',
    'replaces',
    'retry_of',
    'after',
    'visibility',
  ])
}

export function args(value: unknown, allowed: readonly string[]): Args {
  const o = value ?? {}
  if (typeof o !== 'object' || Array.isArray(o)) throw invalid('The arguments must be an object.')
  for (const key of Object.keys(o)) {
    if (!allowed.includes(key)) throw invalid(`Unknown argument ${key}.`)
  }
  return o as Args
}

/**
 * Whether an optional argument was left out. Some models must fill in every field and can only send
 * an empty string for one they do not want, so blank text counts as left out.
 */
export function omitted(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
}

export function id(o: Args, required = false): string | undefined {
  const value = o.id
  if (required ? value === undefined || value === null : omitted(value)) {
    if (required) throw invalid('id is needed.')
    return undefined
  }
  if (typeof value !== 'string' || value.length === 0 || longer(value, ID_CHARS)) {
    throw invalid(`id must be a session id of at most ${ID_CHARS} characters.`)
  }
  return value
}

export function hostArg(o: Args): string | null | undefined {
  const value = o.host
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || longer(value, HOST_CHARS)) {
    throw invalid(`host must be a host id or name of at most ${HOST_CHARS} characters.`)
  }
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

export function projectFilterArg(o: Args): string | undefined {
  const value = o.project
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || longer(value, PROJECT_CHARS)) {
    throw invalid(`project must be a path or name of at most ${PROJECT_CHARS} characters.`)
  }
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

export function projectTargetArg(o: Args): string | null | undefined {
  const value = o.project
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string' || longer(value, PROJECT_CHARS)) {
    throw invalid(`project must be a path, name, or null (at most ${PROJECT_CHARS} characters).`)
  }
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

export function worktreeArg(o: Args): boolean {
  const value = o.worktree
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw invalid('worktree must be true or false.')
  return value
}

export function repositoriesArg(o: Args): string[] | undefined {
  const value = o.repositories
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_START_REPOSITORIES) {
    throw invalid(
      `repositories must be a non-empty list of 1 to ${MAX_START_REPOSITORIES} repository paths or names.`,
    )
  }
  const seen = new Set<string>()
  const list: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      throw invalid('Each entry in repositories must be a non-empty string.')
    }
    const trimmed = item.trim()
    if (trimmed === '' || longer(trimmed, PROJECT_CHARS) || trimmed.includes('\0')) {
      throw invalid(
        `Each entry in repositories must be 1 to ${PROJECT_CHARS} characters without null bytes.`,
      )
    }
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    list.push(trimmed)
  }
  return list
}

export function baseBranchArg(o: Args): string | undefined {
  const value = o.baseBranch
  if (omitted(value)) return undefined
  if (typeof value !== 'string') {
    throw invalid('baseBranch must be a non-empty git branch or ref string.')
  }
  const trimmed = value.trim()
  if (trimmed === '' || trimmed !== value || baseRefProblem(trimmed) !== null) {
    throw invalid(
      `baseBranch must be a valid git branch or ref (1 to ${MAX_BASE_REF_LENGTH} chars, no leading "-" or revision operators).`,
    )
  }
  return trimmed
}

export function title(o: Args): string {
  const value = o.title
  if (typeof value !== 'string' || value.length === 0 || longer(value, TITLE_CHARS)) {
    throw invalid(`title must be 1 to ${TITLE_CHARS} characters.`)
  }
  if (value.trim() === '') throw invalid('title must not be blank.')
  return value
}

export function text(o: Args, key: 'text' | 'prompt'): string {
  const value = o[key]
  if (typeof value !== 'string' || value.length === 0 || longer(value, TEXT_CHARS)) {
    throw invalid(`${key} must be 1 to ${TEXT_CHARS} characters.`)
  }
  if (!value.trim()) throw invalid(`${key} must not be blank.`)
  return value
}

export function query(o: Args): string {
  const value = o.query
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string' || longer(value, QUERY_CHARS)) {
    throw invalid(`query must be text of at most ${QUERY_CHARS} characters.`)
  }
  return folded(value.trim())
}

export function wholeNumber(o: Args, key: string, min: number, max: number): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(`${key} must be a whole number from ${min} to ${max}.`)
  }
  return value
}

export function includeArchived(o: Args): boolean {
  const value = o.include_archived
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw invalid('include_archived must be true or false.')
  return value
}

export function limitsArg(o: Args): boolean {
  const value = o.limits
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw invalid('limits must be true or false.')
  return value
}

export function agent(o: Args): AgentId | undefined {
  const value = o.agent
  if (omitted(value)) return undefined
  if (!isAgentId(value)) throw invalid('agent must be an agent id, as list_agents names it.')
  return value
}

export function option(o: Args, key: 'model' | 'effort' | 'service_tier'): string | undefined {
  const value = o[key]
  if (omitted(value)) return undefined
  if (typeof value !== 'string' || value.length === 0 || longer(value, OPTION_CHARS)) {
    throw invalid(`${key} must be an id, as list_agents gives it.`)
  }
  return value
}

export function retryOfArg(o: Args): string | undefined {
  const value = o.retry_of
  if (omitted(value)) return undefined
  if (typeof value !== 'string' || value.length === 0 || longer(value, ID_CHARS)) {
    throw invalid('retry_of must be a request id, as read_bot_work gives it.')
  }
  return value
}

export function afterArg(o: Args): string | undefined {
  const value = o.after
  if (omitted(value)) return undefined
  if (typeof value !== 'string' || value.length === 0 || longer(value, ID_CHARS)) {
    throw invalid('after must be a request id, as start_session or read_bot_work gives it.')
  }
  return value
}

export function visibilityArg(o: Args, required = false): BotWorkVisibility | undefined {
  const value = o.visibility
  if (required ? value === undefined || value === null : omitted(value)) {
    if (required) throw invalid('visibility must be "bot_private" or "project".')
    return undefined
  }
  if (!isBotWorkVisibility(value)) {
    throw invalid('visibility must be "bot_private" or "project".')
  }
  return value
}

function sessionIdListArg(
  value: unknown,
  name: string,
  allowSingle: boolean,
): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    if (!allowSingle) throw invalid(`${name} must be an array of session ids.`)
    const trimmed = value.trim()
    if (trimmed.length === 0 || longer(trimmed, ID_CHARS)) {
      throw invalid(`${name} must be a non-empty session id of at most ${ID_CHARS} characters.`)
    }
    return [trimmed]
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_BATCH_IDS) {
    throw invalid(
      `${name} must be ${allowSingle ? 'a session id or ' : ''}a non-empty array of at most ${MAX_BATCH_IDS} session ids.`,
    )
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      throw invalid(`${name} entries must be non-empty session ids.`)
    }
    const trimmed = item.trim()
    if (trimmed.length === 0 || longer(trimmed, ID_CHARS)) {
      throw invalid(`${name} entries must be non-empty session ids of at most ${ID_CHARS} chars.`)
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

export function replacesArg(o: Args): string[] | undefined {
  return sessionIdListArg(o.replaces, 'replaces', true)
}

export function excludeArg(o: Args): string[] | undefined {
  const value = o.exclude
  if (Array.isArray(value) && value.length === 0) return []
  return sessionIdListArg(value, 'exclude', false)
}

export function includeFailedArg(o: Args): boolean {
  const value = o.include_failed
  if (value === undefined || value === null) return true
  if (typeof value !== 'boolean') throw invalid('include_failed must be true or false.')
  return value
}

export function roleRef(o: Args): string | undefined {
  const value = o.role
  if (omitted(value)) return undefined
  if (typeof value !== 'string' || value.length === 0 || longer(value, ID_CHARS)) {
    throw invalid('role must be a role id, as list_agents gives it.')
  }
  return value
}

export function mode(o: Args): string | undefined {
  const value = o.mode
  if (omitted(value)) return undefined
  if (typeof value !== 'string' || value.length === 0 || longer(value, START_MODE_CHARS)) {
    throw invalid('mode must be a mode id, as list_agents gives it.')
  }
  return value
}

export function report(o: Args): boolean {
  const value = o.report
  if (value === undefined || value === null) return true
  if (typeof value !== 'boolean') throw invalid('report must be true or false.')
  return value
}

export function detachArg(o: Args): boolean {
  const value = o.detach
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw invalid('detach must be true or false.')
  return value
}

export function now(o: Args): boolean {
  const value = o.now
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw invalid('now must be true or false.')
  return value
}

export function cascadeArg(o: Args): boolean {
  const value = o.cascade
  if (value === undefined || value === null) return true
  if (typeof value !== 'boolean') throw invalid('cascade must be true or false.')
  return value
}

export function summarizeArg(o: Args): boolean {
  const value = o.summarize
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw invalid('summarize must be true or false.')
  return value
}
