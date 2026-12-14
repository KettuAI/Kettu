// How a Bot work session's code change is delivered: what its report becomes, what Kettu tells the
// session next, and what the user's choice on the delivery card sends into it. Kettu adds no rules
// of its own: the steps are the ones the role file asks for.

import {
  BOT_DELIVERY_CHECK_CHARS,
  BOT_DELIVERY_MAX_CHECKS,
  BOT_DELIVERY_RULE_CHARS,
  BOT_DELIVERY_SUMMARY_CHARS,
  botDeliveryMerged,
  botDeliveryStuck,
  isBotDeliveryStepKind,
  orderedSteps,
  parseBotDeliveryCheck,
  parseBotDeliveryStep,
  type BotDelivery,
  type BotDeliveryAction,
  type BotDeliveryCheck,
  type BotDeliveryStep,
} from '@shared/bot-delivery'

export const REPORT_DELIVERY = 'report_delivery'

/** What a work session reports through `report_delivery`. */
export interface BotDeliveryReport {
  summary: string
  checks: BotDeliveryCheck[]
  checksMs: number | null
  rule: string | null
  /** The rule's steps as the session sees them; Kettu's own cleanup is never among them. */
  steps: BotDeliveryStep[]
}

/** The change in the worktree, as Kettu reads it. */
export interface BotWorkChange {
  base: string
  added: number | null
  removed: number | null
  files: number | null
  /** Changed, staged and untracked files not committed yet; null when it could not be read. */
  uncommitted?: number | null
}

/** Reads `report_delivery`'s arguments; a string says what is wrong with them. */
export function parseDeliveryReport(o: Record<string, unknown>): BotDeliveryReport | string {
  const summary = typeof o.summary === 'string' ? o.summary.trim() : ''
  if (!summary) return 'summary is required: one line on what was done.'
  if (o.checks !== undefined && !Array.isArray(o.checks)) return 'checks must be an array.'
  const checks: BotDeliveryCheck[] = []
  for (const raw of (o.checks as unknown[] | undefined) ?? []) {
    const check = parseBotDeliveryCheck(raw)
    if (!check) return 'Each check needs a name and ok (true or false).'
    checks.push(check)
  }
  if (checks.length > BOT_DELIVERY_MAX_CHECKS) {
    return `Report at most ${BOT_DELIVERY_MAX_CHECKS} checks.`
  }
  const seconds = o.checks_seconds
  if (seconds !== undefined && (typeof seconds !== 'number' || !(seconds >= 0))) {
    return 'checks_seconds must be a number of seconds.'
  }
  if (o.rule !== undefined && o.rule !== null && typeof o.rule !== 'string') {
    return 'rule must be a string, or null when the role file says nothing.'
  }
  const rule = typeof o.rule === 'string' && o.rule.trim() ? o.rule.trim() : null
  if (o.steps !== undefined && !Array.isArray(o.steps)) return 'steps must be an array.'
  const steps: BotDeliveryStep[] = []
  for (const raw of (o.steps as unknown[] | undefined) ?? []) {
    const kind = (raw as { kind?: unknown } | null)?.kind
    if (kind === 'cleanup') return 'Kettu cleans up the worktree itself; leave cleanup out.'
    const step = parseBotDeliveryStep(raw)
    if (!step || !isBotDeliveryStepKind(kind)) {
      return 'Each step needs kind (push, pr, ci or merge) and state (todo, running, done or failed).'
    }
    steps.push(step)
  }
  return {
    summary: summary.slice(0, BOT_DELIVERY_SUMMARY_CHARS),
    checks: checks.map((check) => ({
      ...check,
      name: check.name.slice(0, BOT_DELIVERY_CHECK_CHARS),
    })),
    checksMs: typeof seconds === 'number' ? Math.round(seconds * 1000) : null,
    rule: rule ? rule.slice(0, BOT_DELIVERY_RULE_CHARS) : null,
    steps: orderedSteps(steps),
  }
}

/** What a work session hears when it reports a change whose checks did not all pass. */
export const CHECKS_FAILED_TEXT =
  'A check failed, so the change is not delivered. Keep fixing it and report again once ' +
  'every check passes, or say where you are stuck.'

/** Whether every check the session ran passed; a change whose checks failed is not delivered. */
export function checksPassed(report: Pick<BotDeliveryReport, 'checks'>): boolean {
  return report.checks.every((check) => check.ok)
}

/** The cleanup step Kettu adds after a merge, done once it removed the worktree. */
function withCleanup(steps: BotDeliveryStep[], cleanedAt: number | undefined): BotDeliveryStep[] {
  const own = steps.filter((step) => step.kind !== 'cleanup')
  if (!own.some((step) => step.kind === 'merge')) return own
  return [...own, { kind: 'cleanup', state: cleanedAt !== undefined ? 'done' : 'todo' }]
}

/**
 * The delivery a report makes, keeping what the user chose and what Kettu did on an earlier one.
 * A user's choice gives a change without a rule the steps of that choice.
 */
export function deliveryFromReport(
  previous: BotDelivery | undefined,
  report: BotDeliveryReport,
  change: BotWorkChange | null,
  now: number,
): BotDelivery {
  const choice = previous?.choice
  const cleanedAt = previous?.cleanedAt
  // Only the first report can tell a worktree left empty: a change merged later diffs empty too.
  const empty =
    (previous === undefined || previous.empty === true) &&
    change !== null &&
    change.files === 0 &&
    change.uncommitted === 0
  // Steps reported before keep their state unless the session reports them again.
  const known = new Map((previous?.steps ?? []).map((step) => [step.kind, step]))
  for (const step of report.steps) known.set(step.kind, step)
  const mergedReported = known.get('merge')?.state === 'done'
  const ruled = report.rule !== null || choice === 'push_pr' || choice === 'merge' || mergedReported
  const steps = ruled && !empty ? withCleanup(orderedSteps([...known.values()]), cleanedAt) : []
  return {
    summary: report.summary,
    checks: report.checks,
    checksMs: report.checksMs,
    rule: report.rule,
    steps,
    base: change?.base ?? previous?.base ?? null,
    added: change?.added ?? previous?.added ?? null,
    removed: change?.removed ?? previous?.removed ?? null,
    files: change?.files ?? previous?.files ?? null,
    ...(previous?.held ? { held: true as const } : {}),
    ...(choice ? { choice } : {}),
    ...(cleanedAt !== undefined ? { cleanedAt } : {}),
    ...(empty ? { empty: true as const } : {}),
    reportedAt: now,
  }
}

/**
 * Marks a delivery's change as merged without claiming its worktree has been removed yet
 * (e.g. when merged locally or via cherry-pick while another session still holds the worktree).
 */
export function deliveryMerged(delivery: BotDelivery): BotDelivery {
  const existing = delivery.steps.find((step) => step.kind === 'merge')
  const mergeStep: BotDeliveryStep = existing
    ? { ...existing, state: 'done' }
    : { kind: 'merge', state: 'done', ...(delivery.base ? { into: delivery.base } : {}) }
  const steps = withCleanup(
    orderedSteps([...delivery.steps.filter((step) => step.kind !== 'merge'), mergeStep]),
    delivery.cleanedAt,
  )
  const next: BotDelivery = { ...delivery, steps }
  delete next.stoppedAt
  return next
}

/**
 * The delivery once its worktree is gone: removed by Kettu after `merged`, or already gone, in
 * which case nothing says it was merged.
 */
export function deliveryCleaned(delivery: BotDelivery, now: number, merged: boolean): BotDelivery {
  const base = merged ? deliveryMerged(delivery) : delivery
  const steps = base.steps.map((step) =>
    (merged && step.kind === 'merge') || step.kind === 'cleanup'
      ? { ...step, state: 'done' as const }
      : step,
  )
  const next: BotDelivery = { ...base, steps, cleanedAt: now }
  delete next.stoppedAt
  return next
}

/**
 * The delivery once its work session's turn ended: marked stopped when steps of its rule are left,
 * so it waits for the user.
 */
export function deliveryStopped(delivery: BotDelivery, now: number): BotDelivery {
  const marked = { ...delivery, stoppedAt: now }
  return botDeliveryStuck(marked) && !botDeliveryStuck(delivery) ? marked : delivery
}

/** The delivery once the user acted on its card; what the session does next starts afresh. */
export function deliveryAfterAction(current: BotDelivery, action: BotDeliveryAction): BotDelivery {
  const delivery = { ...current }
  delete delivery.stoppedAt
  switch (action) {
    case 'hold':
      return { ...delivery, held: true }
    case 'continue': {
      const rest = { ...delivery }
      delete rest.held
      return rest
    }
    case 'push_pr':
      return {
        ...delivery,
        choice: 'push_pr',
        steps: [
          { kind: 'push', state: 'todo' },
          { kind: 'pr', state: 'todo' },
        ],
      }
    case 'merge':
      return {
        ...delivery,
        choice: 'merge',
        steps: withCleanup(
          [
            { kind: 'push', state: 'todo' },
            { kind: 'merge', state: 'todo', ...(delivery.base ? { into: delivery.base } : {}) },
          ],
          delivery.cleanedAt,
        ),
      }
    case 'discard':
      return { ...delivery, choice: 'discard', steps: [] }
  }
}

/** What `report_delivery` tells the session to do next. */
export function deliveryNextText(delivery: BotDelivery): string {
  if (delivery.choice === 'discard') {
    return 'The user discarded this change: stop here and do not push it.'
  }
  if (delivery.empty) {
    return (
      'Recorded. The worktree holds no change, so there is nothing to deliver: push nothing, ' +
      'open no pull request and merge nothing. End your turn with a short note; Kettu removes ' +
      'the worktree.'
    )
  }
  if (botDeliveryMerged(delivery)) {
    return (
      'Recorded. The change is merged; Kettu removes the worktree itself. End your turn with a ' +
      'short note.'
    )
  }
  if (delivery.rule === null && delivery.choice === undefined) {
    return (
      'Recorded. The role file says nothing about delivering this project, so leave the change ' +
      'committed in its worktree: do not push it, open no pull request and merge nothing. End ' +
      'your turn with a short note; the user picks what happens from the delivery card.'
    )
  }
  const failed = botDeliveryStuck(delivery)
  if (failed?.failed) {
    return (
      `Recorded. The ${failed.step.kind} step failed, so the delivery card now waits for the ` +
      'user. If you can fix what failed, do it and report again; otherwise end your turn with a ' +
      'short note on what failed.'
    )
  }
  const hold = delivery.held
    ? ' The user asked you to hold before merging: do not merge; stop once the steps before the merge are done.'
    : ''
  return (
    'Recorded. Now deliver as the rule says, with git and gh, within your level. Call ' +
    'report_delivery again with the same summary and checks each time a step moves (running, ' +
    'done or failed), with the pull request number once it is open. Kettu removes the worktree ' +
    'itself after the merge; do not remove it.' +
    hold
  )
}

/** What Kettu sends into the work session when the user acts on its delivery card. */
export function deliveryActionText(
  action: BotDeliveryAction,
  delivery: BotDelivery,
): string | null {
  const base = delivery.base ?? 'the base branch'
  switch (action) {
    case 'push_pr':
      return (
        `[Kettu] The user chose to push this change and open a pull request into ${base}. ` +
        'Push the branch and open the pull request with git and gh, report each step with ' +
        'report_delivery (push, then pr with its number), and do not merge it.'
      )
    case 'merge':
      return (
        `[Kettu] The user chose to merge this change into ${base}. Merge it the way this ` +
        'project merges, with git and gh, and report each step with report_delivery (push, then ' +
        'merge). Kettu removes the worktree afterwards.'
      )
    case 'hold':
      return (
        '[Kettu] The user asked you to hold this change before merging. Do not merge it; ' +
        'finish any step before the merge, report it with report_delivery, and stop.'
      )
    case 'continue':
      return (
        '[Kettu] The user lets the merge go ahead: carry on delivering as the rule says and ' +
        'report each step with report_delivery.'
      )
    case 'discard':
      return null
  }
}

/** The instructions a work session that changes code gets, ahead of its own task. */
export function deliveryContext(params: {
  botName: string
  botHandle: string
  branch: string | null
  role: string
}): string {
  return [
    '<kettu-bot-work>',
    `You are doing work for Kettu Bot "${params.botName}" (@${params.botHandle}). This session changes code in its own git worktree${params.branch ? ` on branch ${params.branch}` : ''}; keep every change there and commit it.`,
    'Before delivering, run the checks the role file names. When it names none, run the type check, the tests related to your change and the build that this project has. When a check fails, do not deliver: keep fixing, or say where you are stuck.',
    `When the checks pass, call ${REPORT_DELIVERY} once with a one-line summary of what was done, the checks you ran with their results, how long they took, the role file's delivery rule for this project in one line (null when it says nothing about delivering this project), and the steps that rule asks for (push, pr, ci, merge) in order. Its answer tells you what to do next.`,
    'When the role file says nothing about delivering this project, leave the change committed in the worktree, do not push it and stop: the user chooses. Pushing, opening pull requests and merging use the user’s own git and gh, within your level; Kettu removes the worktree after the merge.',
    params.role ? `\n## Role instructions (ROLE.md)\n${params.role}` : '',
    '</kettu-bot-work>',
  ]
    .filter(Boolean)
    .join('\n')
}
