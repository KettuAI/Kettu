// The sentences the popover's and PR pane's hand-off buttons put in the session's composer.

import type { TFunction } from 'i18next'
import { isMergeRequest, type ChangedFile, type GitStatus, type PullRequest } from '@shared/git'
import type { PullRequestDiscussionThread } from '@shared/git-discussions'
import { failingRuns, type NextAction } from './next-step'

const MAX_HANDOFF_COMMENT_CHARS = 1500

function clipQuote(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= MAX_HANDOFF_COMMENT_CHARS) return trimmed
  return `${trimmed.slice(0, MAX_HANDOFF_COMMENT_CHARS - 1)}…`
}

function threadLocation(thread: PullRequestDiscussionThread): string | null {
  if (!thread.path) return null
  const end = thread.line ?? thread.originalLine
  if (end === null) return thread.path
  const start = thread.line !== null ? thread.startLine : thread.originalStartLine
  return start !== null && start < end ? `${thread.path}:${start}-${end}` : `${thread.path}:${end}`
}

function formatDiscussionBlock(thread: PullRequestDiscussionThread, t: TFunction<'git'>): string {
  const location = threadLocation(thread) ?? t('pane.pr.discussions.general')
  const outdated = thread.outdated ? ` (${t('pane.pr.discussions.outdated')})` : ''
  const entries = thread.comments.map((comment) => {
    const who =
      comment.author?.name?.trim() ||
      comment.author?.login ||
      t('pane.pr.discussions.unknownAuthor')
    const quoted = clipQuote(comment.body)
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join('\n')
    return `${who}:\n${quoted}`
  })
  return `- \`${location}\`${outdated}\n${entries.join('\n\n')}`
}

/**
 * Formats one external review discussion for the session's composer without sending it, clearly
 * marking the text as someone else's review comment.
 */
export function handOffDiscussionText(
  pr: PullRequest,
  thread: PullRequestDiscussionThread,
  t: TFunction<'git'>,
): string | null {
  if (thread.comments.length === 0) return null
  const mr = isMergeRequest(pr)
  const lead = t(mr ? 'handOff.discussionMr' : 'handOff.discussion', { number: pr.number })
  return `${lead}\n\n${formatDiscussionBlock(thread, t)}`
}

/**
 * Formats every unresolved external review discussion for the session's composer without sending
 * it, clearly marking the text as someone else's review comments.
 */
export function handOffAllDiscussionsText(
  pr: PullRequest,
  threads: readonly PullRequestDiscussionThread[],
  t: TFunction<'git'>,
): string | null {
  const active = threads.filter((thread) => !thread.resolved && thread.comments.length > 0)
  if (active.length === 0) return null
  if (active.length === 1) return handOffDiscussionText(pr, active[0]!, t)
  const mr = isMergeRequest(pr)
  const lead = t(mr ? 'handOff.discussionsAllMr' : 'handOff.discussionsAll', {
    number: pr.number,
    count: active.length,
  })
  return `${lead}\n\n${active.map((thread) => formatDiscussionBlock(thread, t)).join('\n\n')}`
}

/** One sentence for the session's composer; the user reads it, changes it and sends it. */
export function handOffText(
  action: NextAction,
  status: GitStatus,
  pr: PullRequest | null,
  files: readonly ChangedFile[] | null,
  t: TFunction<'git'>,
): string | null {
  const branch = status.head.branch ?? ''
  switch (action) {
    case 'handOffFix': {
      if (!pr) return null
      const mr = isMergeRequest(pr)
      const names = failingRuns(pr)
      return names.length > 1
        ? t(mr ? 'handOff.fixManyMr' : 'handOff.fixMany', {
            number: pr.number,
            checks: names.slice(0, 4).join(', '),
          })
        : t(mr ? 'handOff.fixMr' : 'handOff.fix', { number: pr.number, check: names[0] ?? '' })
    }
    case 'handOffConflicts': {
      const conflicted = (files ?? []).filter((file) => file.status === 'conflicted')
      const named = conflicted.slice(0, 5).map((file) => file.path)
      const more = conflicted.length - named.length
      const list = named.join(', ') + (more > 0 ? t('handOff.andMore', { count: more }) : '')
      const operation = status.operation ? t(`handOff.operation.${status.operation.kind}`) : null
      // A conflict with no operation stopped, such as a stash applied, has no operation to name.
      const key = `${operation ? 'stopped' : 'loose'}${list ? 'In' : ''}` as const
      return t(`handOff.${key}`, { operation, branch, files: list })
    }
    case 'handOffRebase':
      return t('handOff.rebase', { branch, upstream: status.upstream?.name ?? '' })
    default:
      return null
  }
}
