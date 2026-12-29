import { hostIsSince } from './project-menu'
import { cutText } from './whole-text'
// How a Bot's code change is delivered: what its work session reports once it checked its change,
// the steps its role file asks for, and what the user chose when the role file says nothing.

/** The steps a role file may ask for, in the order a change goes through them. */
export const BOT_DELIVERY_STEPS = ['push', 'pr', 'ci', 'merge', 'cleanup'] as const
export type BotDeliveryStepKind = (typeof BOT_DELIVERY_STEPS)[number]

export type BotDeliveryStepState = 'todo' | 'running' | 'done' | 'failed'

export interface BotDeliveryStep {
  kind: BotDeliveryStepKind
  state: BotDeliveryStepState
  /** The pull request's number, on the `pr` step. */
  pr?: number
  /** Checks that passed and all checks, on the `ci` step while it runs. */
  passed?: number
  total?: number
  /** The branch merged into, on the `merge` step. */
  into?: string
}

/** One check the work session ran before delivering, such as the type check or the tests. */
export interface BotDeliveryCheck {
  name: string
  ok: boolean
  /** How many it ran, such as the number of tests. */
  count?: number
}

/** What the user chose on a change its role file says nothing about. */
export type BotDeliveryChoice = 'discard' | 'push_pr' | 'merge'

/** What the user may do from a delivery card. */
export type BotDeliveryAction = BotDeliveryChoice | 'hold' | 'continue'

/** Why a discard was refused: the session runs, or already went on after the delivery. */
export type BotDeliveryGoesOn = 'running' | 'reworked'

export interface BotDelivery {
  /** What was done, one line. */
  summary: string
  checks: BotDeliveryCheck[]
  /** How long the checks took. */
  checksMs: number | null
  /** The role file's delivery rule for this project in one line; null when it says nothing. */
  rule: string | null
  /** The steps the rule asks for; empty without a rule. */
  steps: BotDeliveryStep[]
  /** The branch the change was cut from. */
  base: string | null
  added: number | null
  removed: number | null
  files: number | null
  /** The user asked it to stop before merging. */
  held?: true
  choice?: BotDeliveryChoice
  /** When Kettu removed its worktree, after a merge or a discard. */
  cleanedAt?: number
  /** The work left no change in its worktree, so there is nothing to deliver. */
  empty?: true
  /**
   * When the work session's turn ended with steps of its rule still to do and the change still in
   * its worktree; a later report or turn clears it.
   */
  stoppedAt?: number
  /**
   * When a stuck rule-based delivery was handed to the Bot's owning chat via `[Bot work report]`
   * and is waiting for that chat turn to settle or fail. While set, the delivery stays out of
   * Waiting for you; a normal chat turn turns it into `passedAt`, while a failed/skipped report or
   * chat turn clears `triaging` so it falls back to Waiting for you.
   */
  triaging?: true
  /**
   * When the user moved on in chat, the Bot coordinator took over a stuck delivery, or the work
   * session was reworked instead of picking an action on this waiting delivery card, so it stops
   * waiting for a card click while keeping the worktree eligible for later merge/cleanup
   * convergence or a newer `report_delivery`.
   */
  passedAt?: number
  /**
   * True when `passedAt` was set only by continuing in the Bot chat (without reworking the work
   * session itself), so the unsettled worktree stays actionable (Merge / Push & PR / Discard) on
   * its delivery card while clearing attention dots and Inbox nagging.
   */
  passedInChat?: true
  reportedAt: number
}

export const BOT_DELIVERY_SUMMARY_CHARS = 200
export const BOT_DELIVERY_RULE_CHARS = 300
export const BOT_DELIVERY_CHECK_CHARS = 60
export const BOT_DELIVERY_MAX_CHECKS = 8

/** First host version that accepts an optional `note` on `bots.deliveryAction`. */
export const BOT_DELIVERY_ACTION_NOTE_SINCE = '0.1.111'

/**
 * Whether a Bot's home host accepts `note` on `bots.deliveryAction`. Local desktop hosts
 * (`version` absent and `remote = false`), dev/test builds (`0.0.0`), and hosts at or above
 * `0.1.111` do; `0.1.110` and older hosts drop `note`.
 */
export function hostSupportsBotDeliveryActionNote(
  version: string | null | undefined,
  remote = false,
): boolean {
  if (version) return hostIsSince(version, BOT_DELIVERY_ACTION_NOTE_SINCE)
  return !remote
}

const STEP_KINDS: ReadonlySet<string> = new Set(BOT_DELIVERY_STEPS)
const STEP_STATES: ReadonlySet<string> = new Set(['todo', 'running', 'done', 'failed'])
const CHOICES: ReadonlySet<string> = new Set(['discard', 'push_pr', 'merge'])

export function isBotDeliveryStepKind(value: unknown): value is BotDeliveryStepKind {
  return typeof value === 'string' && STEP_KINDS.has(value)
}

export function isBotDeliveryStepState(value: unknown): value is BotDeliveryStepState {
  return typeof value === 'string' && STEP_STATES.has(value)
}

export function isBotDeliveryChoice(value: unknown): value is BotDeliveryChoice {
  return typeof value === 'string' && CHOICES.has(value)
}

export function isBotDeliveryAction(value: unknown): value is BotDeliveryAction {
  return isBotDeliveryChoice(value) || value === 'hold' || value === 'continue'
}

const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null

const text = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? cutText(trimmed, max) : null
}

export function parseBotDeliveryStep(raw: unknown): BotDeliveryStep | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (!isBotDeliveryStepKind(o.kind) || !isBotDeliveryStepState(o.state)) return null
  const pr = count(o.pr)
  const passed = count(o.passed)
  const total = count(o.total)
  const into = text(o.into, 200)
  return {
    kind: o.kind,
    state: o.state,
    ...(pr !== null && pr > 0 ? { pr } : {}),
    ...(passed !== null && total !== null && total > 0 && passed <= total ? { passed, total } : {}),
    ...(into ? { into } : {}),
  }
}

export function parseBotDeliveryCheck(raw: unknown): BotDeliveryCheck | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const name = text(o.name, BOT_DELIVERY_CHECK_CHARS)
  if (!name || typeof o.ok !== 'boolean') return null
  const n = count(o.count)
  return { name, ok: o.ok, ...(n !== null && n > 0 ? { count: n } : {}) }
}

/** A delivery as stored or sent, read from untrusted input; null when it is not one. */
export function parseBotDelivery(raw: unknown): BotDelivery | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const summary = text(o.summary, BOT_DELIVERY_SUMMARY_CHARS)
  if (!summary || typeof o.reportedAt !== 'number') return null
  const checks = Array.isArray(o.checks)
    ? o.checks
        .map(parseBotDeliveryCheck)
        .filter((item): item is BotDeliveryCheck => item !== null)
        .slice(0, BOT_DELIVERY_MAX_CHECKS)
    : []
  const steps = Array.isArray(o.steps)
    ? o.steps.map(parseBotDeliveryStep).filter((item): item is BotDeliveryStep => item !== null)
    : []
  return {
    summary,
    checks,
    checksMs: count(o.checksMs),
    rule: text(o.rule, BOT_DELIVERY_RULE_CHARS),
    steps: orderedSteps(steps),
    base: text(o.base, 200),
    added: count(o.added),
    removed: count(o.removed),
    files: count(o.files),
    ...(o.held === true ? { held: true as const } : {}),
    ...(isBotDeliveryChoice(o.choice) ? { choice: o.choice } : {}),
    ...(typeof o.cleanedAt === 'number' ? { cleanedAt: o.cleanedAt } : {}),
    ...(o.empty === true ? { empty: true as const } : {}),
    ...(typeof o.stoppedAt === 'number' ? { stoppedAt: o.stoppedAt } : {}),
    ...(o.triaging === true ? { triaging: true as const } : {}),
    ...(typeof o.passedAt === 'number' ? { passedAt: o.passedAt } : {}),
    ...(o.passedInChat === true ? { passedInChat: true as const } : {}),
    reportedAt: o.reportedAt,
  }
}

/** One step of each kind, in delivery order. */
export function orderedSteps(steps: readonly BotDeliveryStep[]): BotDeliveryStep[] {
  const byKind = new Map<BotDeliveryStepKind, BotDeliveryStep>()
  for (const step of steps) byKind.set(step.kind, step)
  return BOT_DELIVERY_STEPS.flatMap((kind) => {
    const step = byKind.get(kind)
    return step ? [step] : []
  })
}

/** The step of a delivery that did not go through, and whether it failed or was left to do. */
export interface BotDeliveryStuck {
  step: BotDeliveryStep
  failed: boolean
}

/** Whether a delivery records any automated git delivery step (push, pr, ci or merge). */
export function botDeliveryHasSteps(delivery: BotDelivery | null | undefined): boolean {
  return delivery?.steps.some((step) => step.kind !== 'cleanup') === true
}

function findStuckStep(delivery: BotDelivery): BotDeliveryStuck | null {
  const steps = delivery.steps.filter((step) => step.kind !== 'cleanup')
  const failed = steps.find((step) => step.state === 'failed')
  if (failed) return { step: failed, failed: true }
  if (delivery.stoppedAt === undefined) return null
  const left = steps.find(
    (step) => step.state !== 'done' && !(delivery.held && step.kind === 'merge'),
  )
  return left ? { step: left, failed: false } : null
}

/**
 * The step that failed or was left unfinished after turn end, even while Bot-chat triage is
 * holding the delivery out of Waiting for you.
 */
export function botDeliveryStuckStep(
  delivery: BotDelivery | null | undefined,
): BotDeliveryStuck | null {
  if (!delivery || delivery.empty || delivery.choice === 'discard') return null
  if (
    delivery.cleanedAt !== undefined ||
    delivery.passedAt !== undefined ||
    botDeliveryMerged(delivery)
  ) {
    return null
  }
  return findStuckStep(delivery)
}

/**
 * The step a delivery with steps did not get through: one that failed, or, once its work
 * session's turn ended, the first one still to do. A merge the user held is not left to do, and a
 * stuck delivery currently under Bot-chat triage does not wait for the user yet.
 */
export function botDeliveryStuck(
  delivery: BotDelivery | null | undefined,
): BotDeliveryStuck | null {
  if (!delivery || delivery.triaging === true) return null
  return botDeliveryStuckStep(delivery)
}

/**
 * Whether a delivery waits for the user: the role file said nothing for its project (or no
 * automated git delivery steps were recorded), so the change stays in its worktree until the user
 * picks what happens to it; or its steps stopped short and are not being triaged by the Bot chat.
 */
export function botDeliveryWaits(delivery: BotDelivery | null | undefined): boolean {
  if (!delivery) return false
  if (botDeliveryMerged(delivery)) return false
  if (delivery.passedAt !== undefined || delivery.triaging === true) return false
  const awaitingChoice =
    delivery.empty !== true &&
    delivery.choice === undefined &&
    delivery.cleanedAt === undefined &&
    !botDeliveryHasSteps(delivery)
  return awaitingChoice || botDeliveryStuck(delivery) !== null
}

/**
 * Whether a delivery's worktree can still be acted on from its card (Merge / Push & PR / Discard):
 * either currently waiting for a decision (`botDeliveryWaits`), or quieted only by a follow-up
 * message in the Bot chat (`passedInChat: true`) without the worktree being merged, discarded,
 * cleaned up, or reworked.
 */
export function botDeliveryCanAct(delivery: BotDelivery | null | undefined): boolean {
  if (!delivery || delivery.empty === true) return false
  if (
    delivery.cleanedAt !== undefined ||
    delivery.choice === 'discard' ||
    delivery.triaging === true ||
    botDeliveryMerged(delivery)
  ) {
    return false
  }
  if (botDeliveryWaits(delivery)) return true
  if (delivery.passedAt !== undefined && delivery.passedInChat === true) {
    return !delivery.steps.some((step) => step.state === 'running')
  }
  return false
}

/** The pull request a delivery opened, from its `pr` step. */
export function botDeliveryPr(delivery: BotDelivery | null | undefined): number | null {
  return delivery?.steps.find((step) => step.kind === 'pr')?.pr ?? null
}

/** Whether a delivery already opened a pull request (by step completion or recorded PR number). */
export function botDeliveryHasPr(delivery: BotDelivery | null | undefined): boolean {
  return (
    delivery?.steps.some(
      (step) => step.kind === 'pr' && (step.state === 'done' || step.pr !== undefined),
    ) === true
  )
}

/** Whether a delivery is behind the work: its change was thrown away, or merged and cleaned up. */
export function botDeliveryOver(delivery: BotDelivery): boolean {
  return delivery.cleanedAt !== undefined || delivery.choice === 'discard'
}

/** Whether a delivery's change is merged, by its `merge` step. */
export function botDeliveryMerged(delivery: BotDelivery | null | undefined): boolean {
  return delivery?.steps.some((step) => step.kind === 'merge' && step.state === 'done') === true
}

/**
 * Whether a `BotDelivery` is waiting on a user decision (Merge / Push & PR / Discard / Continue):
 * non-empty, not cleaned up, not discarded or merged, and either has no automatic delivery
 * rule/steps with no choice yet, is held before merge, or stopped/failed mid-step.
 */
export function isBotDeliveryPendingDecision(delivery: BotDelivery | null | undefined): boolean {
  if (!delivery || delivery.empty === true) return false
  if (
    delivery.cleanedAt !== undefined ||
    delivery.choice === 'discard' ||
    delivery.passedAt !== undefined ||
    delivery.triaging === true
  ) {
    return false
  }
  if (botDeliveryMerged(delivery)) return false
  if (delivery.held === true || delivery.triaging === true) return true
  const awaitingChoice = delivery.choice === undefined && !botDeliveryHasSteps(delivery)
  return awaitingChoice || botDeliveryStuck(delivery) !== null
}

/**
 * Whether a `BotDelivery` still holds in-flight, held, undecided, stuck, or unmerged non-cleanup
 * work that must protect its session from archived `bot_work` retention cleanup.
 */
export function hasPendingBotDelivery(delivery: BotDelivery | null | undefined): boolean {
  if (!delivery) return false
  if (delivery.steps.some((step) => step.state === 'running')) return true
  if (
    delivery.empty === true ||
    delivery.choice === 'discard' ||
    delivery.cleanedAt !== undefined ||
    delivery.passedAt !== undefined
  ) {
    return false
  }
  if (botDeliveryMerged(delivery)) return false
  if (delivery.held === true || delivery.triaging === true) return true
  if (botDeliveryWaits(delivery) || isBotDeliveryPendingDecision(delivery)) return true
  return delivery.steps.some((step) => step.kind !== 'cleanup' && step.state !== 'done')
}
