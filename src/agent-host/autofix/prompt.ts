import { createHash } from 'node:crypto'
import type { AutoFixContext } from '@shared/autofix'
import type { PullRequest } from '@shared/git'

/** Builds an idempotent digest over PR head SHA, failed checks, and unresolved review items. */
export function buildTriggerDigest(pr: PullRequest, context: AutoFixContext): string {
  const head = context.headOid ?? pr.headOid ?? ''
  const failedRuns = pr.checks.runs
    .filter((run) => run.outcome === 'failed')
    .map((run) => `${run.name}:${run.outcome}`)
    .sort()
  const logs = context.failedCheckLogs
    .map((entry) => `${entry.name}:${entry.runId ?? ''}:${entry.kind}:${entry.summary}`)
    .sort()
  const reviews = context.latestReviews.map((entry) => `${entry.id}:${entry.state}`).sort()
  const threads = context.reviewThreads
    .map((thread) => `${thread.id}:${thread.comments.length}`)
    .sort()
  const comments = context.issueComments.map((comment) => comment.id).sort()

  return createHash('sha256')
    .update(
      JSON.stringify({
        head,
        review: pr.review,
        failedRuns,
        logs,
        reviews,
        threads,
        comments,
      }),
    )
    .digest('hex')
    .slice(0, 16)
}

export function latestReviewId(context: AutoFixContext, pr: PullRequest): string | null {
  return context.latestReviews.at(-1)?.id ?? context.issueComments.at(-1)?.id ?? pr.review ?? null
}

/** Synthesizes a structured AutoFix prompt from PR metadata, CI failure logs, and review feedback. */
export function synthesizeAutoFixPrompt(
  pr: PullRequest,
  context: AutoFixContext,
  options: {
    worktreePath: string
    headBranch: string
    baseBranch: string
    isolated: boolean
  },
): string {
  const sections: string[] = []
  const headSha = context.headOid ?? pr.headOid ?? 'unknown'

  sections.push(
    [
      `# PR AutoFix: ${pr.owner}/${pr.repo}#${pr.number} - ${pr.title}`,
      '',
      `- PR URL: ${pr.url}`,
      `- Branch: \`${options.headBranch}\` -> \`${options.baseBranch}\``,
      `- Head Commit: \`${headSha}\``,
      `- Workspace: \`${options.worktreePath}\` (${options.isolated ? 'isolated temporary worktree' : 'in-place clean PR checkout'})`,
      `- Review Decision: \`${pr.review ?? 'none'}\``,
    ].join('\n'),
  )

  if (context.failedCheckLogs.length > 0) {
    const blocks = context.failedCheckLogs.map((check) => {
      const header = `### ${check.name} (${check.kind})${check.runId ? ` [run ${check.runId}]` : ''}`
      const summary = `- Summary: ${check.summary}`
      const excerpt = check.logExcerpt
        ? ['```text', check.logExcerpt, '```'].join('\n')
        : '_No detailed log output available._'
      return [header, summary, excerpt].join('\n')
    })
    sections.push(['## Failed CI Checks', '', ...blocks].join('\n'))
  }

  const feedbackBlocks: string[] = []
  if (context.latestReviews.length > 0) {
    feedbackBlocks.push('### Latest Reviews')
    for (const review of context.latestReviews) {
      feedbackBlocks.push(
        `- **${review.author ?? 'reviewer'}** (${review.state}): ${review.body || '(no comment body)'}`,
      )
    }
  }
  if (context.reviewThreads.length > 0) {
    feedbackBlocks.push('', '### Unresolved Review Threads')
    for (const thread of context.reviewThreads) {
      const location = thread.path
        ? `${thread.path}${thread.line != null ? `:${thread.line}` : ''}`
        : 'general'
      const body = thread.comments.map((c) => `${c.author ?? 'reviewer'}: ${c.body}`).join(' | ')
      feedbackBlocks.push(`- \`${location}\`${thread.isOutdated ? ' (outdated)' : ''}: ${body}`)
    }
  }
  if (context.issueComments.length > 0) {
    feedbackBlocks.push('', '### Recent PR Comments')
    for (const comment of context.issueComments.slice(-5)) {
      feedbackBlocks.push(`- **${comment.author ?? 'user'}**: ${comment.body}`)
    }
  }
  if (feedbackBlocks.length > 0) {
    sections.push(['## Review Feedback', '', ...feedbackBlocks].join('\n'))
  }

  sections.push(
    [
      '## Instructions & Safety Constraints',
      '1. Fix all reported CI failures and address every unresolved review comment cleanly in this workspace.',
      '2. Run relevant verification commands (typecheck, lint, and affected tests) and confirm they pass.',
      '3. Keep edits minimal and scoped to the PR changes.',
      `4. Do NOT commit or push directly to protected branches (\`${options.baseBranch}\`, \`main\`, \`master\`), and NEVER run \`git push --force\` or \`--force-with-lease\`.`,
      '5. Kettu will commit and push your verified changes back to the PR head branch when this turn finishes (you may also commit locally cleanly on this worktree branch).',
    ].join('\n'),
  )

  return sections.join('\n\n')
}
