// How a Bot work session's code change is delivered: what its report becomes, what Kettu tells the
// session next, and what the user's choice on the delivery card sends into it. Kettu adds no rules
// of its own: the steps are the ones the role file asks for.

import type { BotRequest } from '@shared/bots'
import { normalizeWorktreeBaseBranch } from '@shared/branch-name'
import { isBotWorkRulesContext } from '@shared/prompt-headers'
import { cutText } from '@shared/whole-text'
import { HostError, isHostError } from '../errors'
import { t } from '../i18n'
import {
  BOT_DELIVERY_CHECK_CHARS,
  BOT_DELIVERY_MAX_CHECKS,
  BOT_DELIVERY_RULE_CHARS,
  BOT_DELIVERY_SUMMARY_CHARS,
  botDeliveryCanAct,
  botDeliveryHasSteps,
  botDeliveryMerged,
  botDeliveryPr,
  botDeliveryStuck,
  botDeliveryWaits,
  isBotDeliveryStepKind,
  orderedSteps,
  parseBotDeliveryCheck,
  parseBotDeliveryStep,
  type BotDelivery,
  type BotDeliveryAction,
  type BotDeliveryCheck,
  type BotDeliveryGoesOn,
  type BotDeliveryStep,
} from '@shared/bot-delivery'

export const REPORT_DELIVERY = 'report_delivery'

const MISSING_WORKTREE_ERRNO = new Set(['ENOENT', 'ENOTDIR'])
const MISSING_WORKTREE_RE =
  /no such file or directory|not a git repository|is not a working tree|unable to read current working directory|cannot chdir to|does not exist|is not a directory|not a registered working tree/i

/** Whether a worktree/repo cleanup error indicates the worktree, branch, or repo directory is already gone. */
export function isMissingWorktreeOrRepoError(error: unknown): boolean {
  if (isHostError(error) && error.code === 'not_found') return true
  if (error && typeof error === 'object') {
    const code = (error as NodeJS.ErrnoException).code
    if (
      typeof code === 'string' &&
      (code === 'not_found' || MISSING_WORKTREE_ERRNO.has(code.toUpperCase()))
    ) {
      return true
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return MISSING_WORKTREE_RE.test(message)
}

/** The user's answer on a delivery's card was refused, and nothing was touched. */
export class DeliveryGoesOnError extends HostError {
  constructor(readonly why: BotDeliveryGoesOn) {
    super('restricted', t(why === 'running' ? 'bot.work.stillRunning' : 'bot.work.wentOn'))
  }
}

/** What a work session's computer answers its Bot's home about a discard it refused. */
export function refusedDiscard(error: unknown): { result: 'kept'; refused: BotDeliveryGoesOn } {
  if (error instanceof DeliveryGoesOnError) return { result: 'kept', refused: error.why }
  throw error
}

/** Reads such an answer; null when the discard was not refused. */
export function refusalOf(data: unknown): BotDeliveryGoesOn | null {
  const refused = (data as { refused?: unknown } | null)?.refused
  return refused === 'running' || refused === 'reworked' ? refused : null
}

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
  base: string | null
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
    return 'rule must be a string, or null when no git delivery workflow rule applies.'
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
    summary: cutText(summary, BOT_DELIVERY_SUMMARY_CHARS),
    checks: checks.map((check) => ({
      ...check,
      name: cutText(check.name, BOT_DELIVERY_CHECK_CHARS),
    })),
    checksMs: typeof seconds === 'number' ? Math.round(seconds * 1000) : null,
    rule: rule ? cutText(rule, BOT_DELIVERY_RULE_CHARS) : null,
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
  fallbackBase?: string | null,
): BotDelivery {
  const choice = previous?.choice
  const cleanedAt = previous?.cleanedAt
  // Only the first report can tell a worktree left empty: a change merged later diffs empty too.
  const empty =
    (previous === undefined || previous.empty === true) &&
    change !== null &&
    change.files === 0 &&
    change.uncommitted === 0
  // Steps reported before keep their state unless the session reports them again. After a waiting
  // card was handled outside the card (passedAt), drop unfinished/failed steps from the superseded
  // attempt while preserving any steps that already completed.
  const previousSteps =
    previous?.passedAt !== undefined
      ? (previous.steps ?? []).filter((step) => step.state === 'done')
      : (previous?.steps ?? [])
  const known = new Map(previousSteps.map((step) => [step.kind, step]))
  for (const step of report.steps) known.set(step.kind, step)
  const progressedReported = [...known.values()].some(
    (step) => step.kind !== 'cleanup' && step.state !== 'todo',
  )
  const ruled =
    report.rule !== null || choice === 'push_pr' || choice === 'merge' || progressedReported
  const steps = ruled && !empty ? withCleanup(orderedSteps([...known.values()]), cleanedAt) : []
  const base =
    normalizeWorktreeBaseBranch(change?.base) ??
    normalizeWorktreeBaseBranch(previous?.base) ??
    normalizeWorktreeBaseBranch(fallbackBase) ??
    null
  return {
    summary: report.summary,
    checks: report.checks,
    checksMs: report.checksMs,
    rule: report.rule,
    steps,
    base,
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
  delete next.triaging
  delete next.passedAt
  delete next.passedInChat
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
  delete next.triaging
  delete next.passedAt
  delete next.passedInChat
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

/**
 * Marks a stuck rule-based delivery as handed to the Bot's owning chat via `[Bot work report]`,
 * holding it out of Waiting for you until that chat turn settles or fails.
 */
export function deliveryStartTriage(delivery: BotDelivery): BotDelivery {
  if (delivery.triaging === true || botDeliveryStuck(delivery) === null) return delivery
  return { ...delivery, triaging: true }
}

/** Clears transient Bot-chat triage so an unhandled stuck delivery falls back to Waiting for you. */
export function deliveryEndTriage(delivery: BotDelivery): BotDelivery {
  if (delivery.triaging !== true) return delivery
  const next: BotDelivery = { ...delivery }
  delete next.triaging
  return next
}

/**
 * Marks a waiting or triaging delivery as handled outside its card (the user replied in chat, the
 * Bot coordinator took over, or the work session was reworked), clearing its waiting/stuck state
 * while leaving the worktree intact. Pass `{ inChat: true }` when only the Bot conversation moved
 * on without touching the work session so the unsettled worktree stays actionable on its card.
 */
export function deliveryPassed(
  delivery: BotDelivery,
  now: number,
  options?: { inChat?: boolean },
): BotDelivery {
  const inChat = options?.inChat === true
  const eligible = inChat
    ? botDeliveryWaits(delivery) || delivery.triaging === true
    : botDeliveryCanAct(delivery) || delivery.triaging === true
  if (!eligible) return delivery
  const next: BotDelivery = {
    ...delivery,
    passedAt: now,
    ...(inChat ? { passedInChat: true as const } : {}),
  }
  if (!inChat) delete next.passedInChat
  delete next.stoppedAt
  delete next.triaging
  return next
}

/** A session's delivery with the answers its Bot's home has; what the session reported stays. */
export function deliverySynced(current: BotDelivery | undefined, home: BotDelivery): BotDelivery {
  const next = { ...(current ?? home) }
  if (home.held) next.held = true
  else delete next.held
  if (home.choice) next.choice = home.choice
  else delete next.choice
  if (home.cleanedAt !== undefined) next.cleanedAt = home.cleanedAt
  else delete next.cleanedAt
  if (home.triaging === true) next.triaging = true
  else delete next.triaging
  if (home.passedAt !== undefined) next.passedAt = home.passedAt
  else delete next.passedAt
  if (home.passedInChat === true) next.passedInChat = true
  else delete next.passedInChat
  return next
}

/** The delivery once the user acted on its card; what the session does next starts afresh. */
export function deliveryAfterAction(current: BotDelivery, action: BotDeliveryAction): BotDelivery {
  const delivery = { ...current }
  delete delivery.stoppedAt
  delete delivery.triaging
  delete delivery.passedAt
  delete delivery.passedInChat
  switch (action) {
    case 'hold':
      return { ...delivery, held: true }
    case 'continue': {
      const rest = { ...delivery }
      delete rest.held
      return rest
    }
    case 'push_pr': {
      const existingPush = delivery.steps.find((step) => step.kind === 'push')
      return {
        ...delivery,
        choice: 'push_pr',
        steps: [
          existingPush?.state === 'done' ? existingPush : { kind: 'push', state: 'todo' },
          { kind: 'pr', state: 'todo' },
        ],
      }
    }
    case 'merge': {
      const existingPush = delivery.steps.find((step) => step.kind === 'push')
      const existingPr = delivery.steps.find((step) => step.kind === 'pr')
      const existingCi = delivery.steps.find((step) => step.kind === 'ci')
      const existingMerge = delivery.steps.find((step) => step.kind === 'merge')
      const into = existingMerge?.into ?? delivery.base ?? undefined
      const steps: BotDeliveryStep[] = [
        existingPush?.state === 'done' ? existingPush : { kind: 'push', state: 'todo' },
      ]
      if (existingPr && (existingPr.state === 'done' || existingPr.pr !== undefined)) {
        steps.push(existingPr)
        if (existingCi) {
          steps.push(existingCi.state === 'done' ? existingCi : { kind: 'ci', state: 'todo' })
        }
      }
      steps.push({ kind: 'merge', state: 'todo', ...(into ? { into } : {}) })
      return {
        ...delivery,
        choice: 'merge',
        steps: withCleanup(orderedSteps(steps), delivery.cleanedAt),
      }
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
  if (!botDeliveryHasSteps(delivery) && delivery.choice === undefined) {
    if (delivery.rule === null) {
      return (
        'Recorded. The role file says nothing about delivering this project, so leave the change ' +
        'committed in its worktree: do not push it, open no pull request and merge nothing. End ' +
        'your turn with a short note; the user picks what happens from the delivery card.'
      )
    }
    return (
      'Recorded. No automated git delivery steps (push, pr, ci, merge) were reported, so leave ' +
      'the change committed in its worktree: do not push it, open no pull request and merge ' +
      'nothing. End your turn with a short note; the user picks what happens from the delivery ' +
      'card. If the role file requires automated git delivery steps, call report_delivery again ' +
      'with those steps.'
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
  if (
    botDeliveryHasSteps(delivery) &&
    delivery.steps.every((step) => step.kind === 'cleanup' || step.state === 'done')
  ) {
    return 'Recorded. All reported delivery steps are done; end your turn with a short note.'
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
  note?: string,
): string | null {
  const text = baseDeliveryActionText(action, delivery)
  if (!text) return null
  const trimmed = note?.trim()
  return trimmed ? `${text}\n\nUser note: ${trimmed}` : text
}

function baseDeliveryActionText(action: BotDeliveryAction, delivery: BotDelivery): string | null {
  const base = delivery.base ?? 'the base branch'
  switch (action) {
    case 'push_pr':
      return (
        `[Kettu] The user chose to push this change and open a pull request into ${base}. ` +
        'Push the branch and open the pull request with git and gh, report each step with ' +
        'report_delivery (push, then pr with its number), and do not merge it.'
      )
    case 'merge': {
      const pr = botDeliveryPr(delivery)
      return pr !== null
        ? `[Kettu] The user chose to merge pull request #${pr} into ${base}. Merge it the way ` +
            'this project merges, with git and gh, and report each step with report_delivery ' +
            `(keeping PR #${pr}, then merge). Kettu removes the worktree afterwards.`
        : `[Kettu] The user chose to merge this change into ${base}. Merge it the way this ` +
            'project merges, with git and gh, and report each step with report_delivery (push, then ' +
            'merge). Kettu removes the worktree afterwards.'
    }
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

type RoleSectionMode = 'work_rules' | 'delivery' | 'excluded' | 'neutral'

interface RoleHeadingFrame {
  level: number
  line: string
  mode: RoleSectionMode
  emitted: boolean
}

interface RoleBlockState {
  kind: 'keep' | 'skip'
  indent: number
}

const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/
const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})/
const THEMATIC_BREAK_RE = /^\s{0,3}(?:[-*_]\s*){3,}$/
const LIST_ITEM_RE = /^(?:[-*+]|\d+[.)])\s+/
const LEADING_MARKERS_RE = /^(?:(?:>\s*)*(?:(?:[-*+]|\d+[.)])\s+)?)(?:[*_]{1,3})?/

const ORCHESTRATION_HEADING_RE =
  /\b(?:orchestrat\w*|coordinat\w*|triag\w*|routing|route|dispatch\w*|delegat\w*|intake|handoff|hand-off|escalat\w*|channels?|webhooks?|communication|reporting|main\s+(?:chat|session)|persona|identity)\b|统筹|调度|分流|分派|派发|指派|委派|接单|转交|路由|主会话|主聊天|协调|沟通|汇报|渠道|升级|人设|身份/i

const REVIEW_OR_RESULT_VERIFY_HEADING_RE =
  /\b(?:code\s+review|pr\s+review|pull\s+request\s+review|results?\s+verif\w*)\b|结果验证|代码审查|审查规范/i

const WORK_RULES_HEADING_RE =
  /\b(?:(?:shared\s+)?work(?:er|ing)?(?:\s+(?:sub-?sessions?|sessions?))?|sub-?sessions?)\s+(?:rules?|guidelines?|conventions?|standards?|instructions?|discipline)\b|\b(?:rules?|guidelines?|instructions?)\s+for\s+(?:(?:all\s+)?work(?:er)?\s+)?(?:sub-?sessions?|sessions?)\b|\b(?:cod(?:e|ing)|engineering|development|dev|execution)\s+(?:rules?|standards?|guidelines?|conventions?|discipline|red\s*lines?)\b|(?:工作(?:子?会话)?|子会话)(?:规则|规范|纪律|准则|要求|须知|指令|执行纪律|执行规范)|(?:编码|代码|工程|开发|执行)(?:规范|规则|红线|纪律|准则|约束|要求)/i

const DELIVERY_HEADING_RE =
  /\b(?:deliver(?:y|ing)?|pull\s+requests?|prs?|merg(?:e|ing)|git|branch(?:es|ing)?|push(?:ing)?|release|shipping|verification|pre[- ]?(?:commit|push|merge|delivery)|checks?|testing|tests?|ci\s*(?:&|and|\/)\s*(?:cd|checks?|delivery|merge))\b|交付|合并|合入|分支|推送|提\s*PR|发版|发布规范|发布流程|代码检查|自检|校验|测试规范|验证命令|验证要求|检查与交付|验证与交付|提交规范|提交与交付|Git\s*(?:规范|流程|策略)/i

const PERSONA_LINE_RE =
  /^(?:you\s+(?:are|only|act\s+as|serve\s+as)\b|your\s+(?:role|job|responsibility|responsibilities|duty|duties)\s+(?:is|are)\b|as\s+(?:a|an|the|my)\b|act\s+as\b|你(?:是|只|作为|担任|主要负责|专门负责|的职责|的角色|的定位)|作为(?:我的|一个|一名|本)?)/i

const ORCHESTRATION_TOOL_RE =
  /\b(?:start_session|list_targets|list_agents|list_sessions|get_session|read_session_history|send_message|switch_session_agent|stop_session|rename_session|archive_session|unarchive_session|archive_completed_subsessions|mark_session_read|set_session_visibility|read_bot_work|open_bot_chat|handoff_to_bot|request_bot_target_access|answer_work_request|escalate_work_request|list_bot_channel_targets|send_bot_channel_message|create_bot|update_bot|delete_bot)\b/i

const NON_WORKER_CONTEXT_RE =
  /\b(?:orchestrat(?:e|es|ing|ion|or)|coordinat(?:e|es|ing|ion|or)|triag(?:e|es|ing)|routing)\b|\b(?:only\s+(?:coordinate|orchestrate|triage|dispatch|delegate|plan|supervise|manage|route|verify))\b|\b(?:never|do\s+not|don't)\s+(?:directly\s+)?(?:edit|modify|change|write|touch)\s+(?:project\s+)?(?:code|files)(?:\s+(?:directly|yourself|in\s+this\s+chat|from\s+this\s+chat))?\b|\b(?:main\s+(?:chat|session|conversation)|sibling\s+chat|new\s+session|incoming\s+(?:message|request|chat|session)|external\s+channel|telegram|feishu|lark|discord|slack|webhook)\b|\b(?:rules|notes|inbox)\/[a-z0-9_.-]+\.md\b|统筹|调度|分流|接单|转交|路由规则|主会话|主聊天|新会话|收到(?:新|任务|消息|请求|需求|工单|问题)|只负责.{0,16}(?:调度|统筹|分流|分派|派发|协调|验收|验证)|(?:不要|禁止|严禁|勿|切勿|绝不).{0,12}(?:自己|亲自|直接|在主会话).{0,12}(?:改代码|写代码|修改代码|修改文件|执行|动手|查代码)|(?:推送|合并).{0,8}(?:通知|消息|告警|提醒|汇报|总结|报告)|Bot\s*工作目录|维护流程文件|渠道回复|飞书|钉钉|群聊|私聊/i

const IMPERATIVE_DISPATCH_RE =
  /\b(?:dispatch|delegate|spawn|launch|assign)(?:es|ing)?\b[^\n]{0,40}\b(?:(?:a|an|another|separate|new|other)\s+)?(?:work(?:er)?\s+sessions?|review\s+sessions?|sub-?sessions?|child\s+sessions?|another\s+bot|other\s+bots?|worker|tasks?\s+to|work\s+to|each\s+to)\b|\b(?:start|create|open|send|hand\s*off|pass)\b[^\n]{0,40}\b(?:work(?:er)?\s+sessions?|sub-?sessions?|child\s+sessions?|another\s+bot|other\s+bots?)\b|\b(?:re-?dispatch|dispatch\s+a\s+minimal\s+fix)\b|(?:不要|禁止|严禁|勿|切勿|绝不|须|必须|先|再|自动|单独|另行|重新|统一)?(?:派发|分派|指派|委派)(?!的)(?:其他|新的|另一个|独立|专门|只读|审查|评审|工作会话|子会话|执行会话|审查会话|审阅会话|会话|给)|(?:把|将)[^\n]{0,20}(?:分派|派发|指派|委派|交给|发给|分配给|转给)|(?:交给|发给|分配给|转给|启动|开启|拉起|创建)[^\n]{0,16}(?:工作会话|子会话|执行会话|会话)/i

const BROAD_ORCHESTRATION_LINE_RE =
  /\b(?:dispatch(?:es|ed|ing)?|delegat(?:e|es|ed|ing|ion))\b|\b(?:work(?:er)?\s+sessions?|sub-?sessions?)\b[^\n]{0,30}\b(?:to\s+execute|for\s+execution|to\s+handle|in\s+read-?only\s+scope)\b|分派|派发|指派|委派|(?:工作会话|子会话).{0,16}(?:执行|处理|接手)/i

const REPORT_DELIVERY_RE = /\breport_delivery\b/i

const DELIVERY_LINE_RE =
  /\b(?:open|create|submit|raise|file|draft|make|send|push|merge|target)\b[^\n]{0,40}\b(?:pull\s+requests?|prs?)\b|\bpull\s+requests?\b[^\n]{0,40}\b(?:into|to|against|targeting|base|branch|merge|ci|draft|open|create)\b|\bpr\b[^\n]{0,30}\b(?:into|to|against|targeting|base|branch|merge|ci|checks?|draft)\b|\b(?:squash[- ]?merge|fast[- ]?forward|auto[- ]?merge|direct[- ]?push|force[- ]?push|cherry[- ]?pick|report_delivery|delivery\s+rule)\b|\b(?:push|merge|rebase|commit|land|ship|deliver)\b[^\n]{0,40}\b(?:branch|branches|main|master|dev|develop|staging|release|origin|remote|worktree|changes?|commits?|pr|pull\s+request)\b|\b(?:do\s+not|don't|never|stop\s+before|hold\s+before|wait\s+(?:for|until))\b[^\n]{0,40}\b(?:push(?!\s+back\b)|pushing|merge|merging|ci|checks?|pr|pull\s+request|(?:to|into|against|touch(?:ing)?)\s+(?:main|master|dev))\b|\b(?:leave|keep)\b[^\n]{0,30}\b(?:committed|changes?)\b[^\n]{0,30}\bworktree\b|\b(?:target(?:ing)?|--base|base\s+branch|default\s+branch)\b[^\n]{0,30}(?:dev|main|master|develop|staging|release|[`'"][\w./-]+[`'"])|\b(?:wait\s+for|after|once|until|require)\b[^\n]{0,25}\b(?:ci|checks?|github\s+actions?)\b[^\n]{0,25}\b(?:pass|passes|passing|green|succeed|complete|merge)\b|\b(?:before\s+(?:delivering|pushing|merging|committing|opening\s+a\s+pr|submitting)|pre[- ]?(?:commit|push|merge|delivery))\b|\b(?:run|pass|execute)\b[^\n]{0,35}\b(?:pnpm|npm|yarn|bun|cargo|pytest|vitest|jest|go\s+test|mvn|gradle|gradlew|make|xcodebuild|swift\s+test|typecheck|type[- ]?check|lint(?:er)?|eslint|prettier|format(?::check)?|build|unit\s+tests?|tests?|checks?)\b|`(?:pnpm|npm|yarn|bun|cargo|pytest|vitest|jest|go\s+test|mvn|\.?\/?gradlew|make|xcodebuild|swift\s+test|gh\s+pr|git\s+)[^`]+`|\b(?:gh\s+pr|git\s+(?:push|merge|commit|rebase))\b|(?:提|提交|发起|创建|开|打开|合并|合入|推送).{0,12}(?:PR|Pull\s*Request|拉取请求)|(?:PR|Pull\s*Request|拉取请求).{0,16}(?:到|进|目标|合并|合入|分支|等待|CI)|(?:提交|推送|合入|合并).{0,12}(?:到|进|至).{0,12}(?:分支|dev|main|master|develop|staging|release)|交付|合入|合并|推送|直推|合进|(?:保留|留在).{0,12}(?:worktree|工作树|本地分支)|(?:目标分支|基线分支|基准分支|合入分支|默认分支|分支策略)|(?:禁止|严禁|不要|勿).{0,12}(?:直推|直接推送|直接合并|推送到|合并到|修改\s*main)|(?:等待|等|须|必须).{0,12}(?:CI|检查|测试|维护者|用户|人工).{0,12}(?:通过|绿|确认|批准|合并|合入)|(?:交付前|提交前|合并前|推送前|提\s*PR\s*前|修改(?:代码)?后|改动后).{0,24}(?:运行|跑|执行|通过|检查|测试|单测|构建|编译|lint|typecheck|验证)|(?:运行|跑通|执行|通过).{0,20}(?:单测|单元测试|集成测试|类型检查|代码检查|格式检查|构建|编译|typecheck|lint|vitest|pytest|jest|build|format)/i

function indentWidth(line: string): number {
  let width = 0
  for (const ch of line) {
    if (ch === ' ') width += 1
    else if (ch === '\t') width += 2
    else break
  }
  return width
}

function classifyHeading(text: string): RoleSectionMode | null {
  const isOrch = ORCHESTRATION_HEADING_RE.test(text)
  const isReview = REVIEW_OR_RESULT_VERIFY_HEADING_RE.test(text)
  const isWorkRules = !isReview && WORK_RULES_HEADING_RE.test(text)
  const isDelivery = !isReview && DELIVERY_HEADING_RE.test(text)
  if (isWorkRules && !isOrch) return 'work_rules'
  if (isDelivery && !isOrch) return 'delivery'
  if (isOrch && !isDelivery) return 'excluded'
  if (isDelivery && isOrch) return 'neutral'
  return null
}

function isOrchestrationFenceLine(line: string): boolean {
  return (
    ORCHESTRATION_TOOL_RE.test(line) ||
    NON_WORKER_CONTEXT_RE.test(line) ||
    IMPERATIVE_DISPATCH_RE.test(line)
  )
}

function isOrchestrationOrPersonaLine(trimmed: string, inDeliverySection = false): boolean {
  const content = trimmed.replace(LEADING_MARKERS_RE, '')
  if (
    ORCHESTRATION_TOOL_RE.test(content) ||
    PERSONA_LINE_RE.test(content) ||
    NON_WORKER_CONTEXT_RE.test(content) ||
    IMPERATIVE_DISPATCH_RE.test(content)
  ) {
    return true
  }
  // Worker-only `report_delivery` guidance and concrete delivery rules inside a delivery section
  // should not be dropped solely because they mention "dispatched" / "派发" passively.
  if (REPORT_DELIVERY_RE.test(content)) return false
  if (inDeliverySection && DELIVERY_LINE_RE.test(content)) return false
  return BROAD_ORCHESTRATION_LINE_RE.test(content)
}

/**
 * Extracts explicit worker/coding rules sections (e.g. `## Work Rules`, `## Coding Rules`,
 * `## 编码规范`, `## 工作规则`) from a Bot's `ROLE.md` so all Bot work sub-sessions—including
 * non-worktree, read-only, extra-folder, and workspace sessions—deterministically inherit them
 * while default orchestrator instructions remain isolated.
 */
export function extractWorkRoleRules(roleMarkdown: string): string {
  const normalized = roleMarkdown.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return ''

  const lines = normalized.split('\n')
  const stack: RoleHeadingFrame[] = []
  const out: string[] = []
  let pendingBlank = false
  let fence: { char: '`' | '~'; len: number; keep: boolean } | null = null

  const flushHeadings = (): void => {
    const toEmit = stack.filter((frame) => frame.mode === 'work_rules' && !frame.emitted)
    if (toEmit.length === 0) return
    if (out.length > 0) out.push('')
    for (const frame of toEmit) {
      out.push(frame.line)
      frame.emitted = true
    }
    pendingBlank = false
  }

  const pushKeptLine = (rawLine: string): void => {
    flushHeadings()
    if (pendingBlank && out.length > 0 && out[out.length - 1] !== '') {
      out.push('')
    }
    pendingBlank = false
    out.push(rawLine.trimEnd())
  }

  for (const rawLine of lines) {
    if (fence !== null) {
      const trimmed = rawLine.trim()
      const closeMatch = /^(`{3,}|~{3,})$/.exec(trimmed)
      const closes =
        closeMatch !== null &&
        closeMatch[1]![0] === fence.char &&
        closeMatch[1]!.length >= fence.len
      if (fence.keep) pushKeptLine(rawLine)
      if (closes) fence = null
      continue
    }

    const fenceMatch = FENCE_OPEN_RE.exec(rawLine)
    if (fenceMatch) {
      const keep = (stack.at(-1)?.mode ?? 'neutral') === 'work_rules'
      fence = {
        char: fenceMatch[2]![0] as '`' | '~',
        len: fenceMatch[2]!.length,
        keep,
      }
      if (keep) pushKeptLine(rawLine)
      continue
    }

    const trimmed = rawLine.trim()
    if (!trimmed) {
      if (out.length > 0) pendingBlank = true
      continue
    }

    const headingMatch = HEADING_RE.exec(rawLine)
    if (headingMatch) {
      const level = headingMatch[1]!.length
      const text = headingMatch[2]!.trim()
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
        stack.pop()
      }
      const parentMode: RoleSectionMode = stack.at(-1)?.mode ?? 'neutral'
      const mode = classifyHeading(text) ?? parentMode
      stack.push({ level, line: rawLine.trimEnd(), mode, emitted: false })
      pendingBlank = false
      continue
    }

    if (THEMATIC_BREAK_RE.test(rawLine)) continue

    if ((stack.at(-1)?.mode ?? 'neutral') === 'work_rules') {
      pushKeptLine(rawLine)
    }
  }

  return out.join('\n').trim()
}

/**
 * Extracts only code-verification and git/PR delivery rules from a Bot's `ROLE.md` so worktree
 * worker sessions never inherit the main Bot's persona, triage, routing, or dispatch directives.
 * Explicit `work_rules` sections are excluded here and extracted via `extractWorkRoleRules` so
 * they are never duplicated in `<kettu-bot-work>`.
 */
export function extractWorkDeliveryRules(roleMarkdown: string): string {
  const normalized = roleMarkdown.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return ''

  const lines = normalized.split('\n')
  const stack: RoleHeadingFrame[] = []
  const out: string[] = []
  let pendingBlank = false
  let blockState: RoleBlockState | null = null
  let fence: { char: '`' | '~'; len: number; keep: boolean; lines: string[] } | null = null

  const flushHeadings = (): void => {
    const toEmit = stack.filter((frame) => frame.mode === 'delivery' && !frame.emitted)
    if (toEmit.length === 0) return
    if (out.length > 0) out.push('')
    for (const frame of toEmit) {
      out.push(frame.line)
      frame.emitted = true
    }
    pendingBlank = false
  }

  const pushKeptLine = (rawLine: string): void => {
    flushHeadings()
    if (pendingBlank && out.length > 0 && out[out.length - 1] !== '') {
      out.push('')
    }
    pendingBlank = false
    out.push(rawLine.trimEnd())
  }

  for (const rawLine of lines) {
    if (fence !== null) {
      const trimmed = rawLine.trim()
      const closeMatch = /^(`{3,}|~{3,})$/.exec(trimmed)
      const closes =
        closeMatch !== null &&
        closeMatch[1]![0] === fence.char &&
        closeMatch[1]!.length >= fence.len
      if (fence.keep) fence.lines.push(rawLine.trimEnd())
      if (closes) {
        if (
          fence.keep &&
          !fence.lines.slice(1, -1).some((body) => isOrchestrationFenceLine(body))
        ) {
          flushHeadings()
          if (pendingBlank && out.length > 0 && out[out.length - 1] !== '') {
            out.push('')
          }
          pendingBlank = false
          out.push(...fence.lines)
        }
        fence = null
      }
      continue
    }

    const fenceMatch = FENCE_OPEN_RE.exec(rawLine)
    if (fenceMatch) {
      const indent = indentWidth(fenceMatch[1]!)
      const activeBlock: RoleBlockState | null =
        blockState !== null && indent > blockState.indent ? blockState : null
      blockState = activeBlock
      const currentMode: RoleSectionMode = stack.at(-1)?.mode ?? 'neutral'
      const keep =
        currentMode !== 'excluded' &&
        currentMode !== 'work_rules' &&
        activeBlock?.kind !== 'skip' &&
        (currentMode === 'delivery' || activeBlock?.kind === 'keep')
      fence = {
        char: fenceMatch[2]![0] as '`' | '~',
        len: fenceMatch[2]!.length,
        keep,
        lines: keep ? [rawLine.trimEnd()] : [],
      }
      continue
    }

    const trimmed = rawLine.trim()
    if (!trimmed) {
      if (out.length > 0) pendingBlank = true
      continue
    }

    const headingMatch = HEADING_RE.exec(rawLine)
    if (headingMatch) {
      blockState = null
      const level = headingMatch[1]!.length
      const text = headingMatch[2]!.trim()
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
        stack.pop()
      }
      const parentMode: RoleSectionMode = stack.at(-1)?.mode ?? 'neutral'
      const mode = classifyHeading(text) ?? parentMode
      stack.push({ level, line: rawLine.trimEnd(), mode, emitted: false })
      pendingBlank = false
      continue
    }

    if (THEMATIC_BREAK_RE.test(rawLine)) continue

    const currentMode: RoleSectionMode = stack.at(-1)?.mode ?? 'neutral'
    const indent = indentWidth(rawLine)
    if (blockState !== null) {
      if (indent > blockState.indent) {
        if (blockState.kind === 'skip') continue
        if (isOrchestrationOrPersonaLine(trimmed, currentMode === 'delivery')) {
          if (LIST_ITEM_RE.test(trimmed)) blockState = { kind: 'skip', indent }
          continue
        }
        pushKeptLine(rawLine)
        continue
      }
      blockState = null
    }

    if (currentMode === 'excluded' || currentMode === 'work_rules') continue

    const isList = LIST_ITEM_RE.test(trimmed)
    if (isOrchestrationOrPersonaLine(trimmed, currentMode === 'delivery')) {
      if (isList) blockState = { kind: 'skip', indent }
      continue
    }

    if (currentMode === 'delivery') {
      pushKeptLine(rawLine)
      if (isList) blockState = { kind: 'keep', indent }
      continue
    }

    const content = trimmed.replace(LEADING_MARKERS_RE, '')
    if (DELIVERY_LINE_RE.test(content)) {
      pushKeptLine(rawLine)
      if (isList) blockState = { kind: 'keep', indent }
    }
  }

  return out.join('\n').trim()
}

const LEGACY_BOT_WORK_ROLE_HEADING_RE = /(?:^|\n)## Role instructions \(ROLE\.md\)(?:\r?\n|$)/
const ROLE_HEADING = '## Role instructions (ROLE.md)'
const WORK_RULES_HEADING = '## Work rules (from ROLE.md)'
const DELIVERY_RULES_HEADING = '## Delivery & check rules (apply only when changing code)'
const WORK_RULES_OPEN_TAG = '<kettu-bot-work-rules>'
const WORK_RULES_CLOSE_TAG = '</kettu-bot-work-rules>'
const LEGACY_BOT_WORK_HEADER_RE =
  /^<kettu-bot-work>\r?\nYou are doing work for Kettu Bot "([^"\r\n]+)" \(@([^)\r\n]+)\)\. This session changes code in its own git worktree(?: on branch ([^\r\n;]+))?;/
const MODERN_BOT_WORK_HEADER_RE =
  /^<kettu-bot-work>\r?\nYou are an execution work session running a task dispatched by Kettu Bot "([^"\r\n]+)" \(@([^)\r\n]+)\)/

export { isBotWorkRulesContext }

function buildWorkRulesContextBlock(params: {
  botName: string
  botHandle: string
  workRules: string
}): string {
  return [
    WORK_RULES_OPEN_TAG,
    `You are an execution work session running a task dispatched by Kettu Bot "${params.botName}" (@${params.botHandle}).`,
    "Execute the assigned task directly in this workspace, following the task prompt, the project's own rules, your granted permissions, and the explicit work rules below. Do not act as the Bot's main coordinator, do not triage or re-dispatch this task to another session, and do not start sub-sessions unless the assigned task explicitly asks you to.",
    `\n${WORK_RULES_HEADING}\n${params.workRules}`,
    WORK_RULES_CLOSE_TAG,
  ].join('\n')
}

/**
 * The explicit work-rules context block injected into non-worktree Bot work sub-sessions (such as
 * read-only, `worktree: false`, extra-folder, non-Git, or workspace sessions). Returns `null` when
 * `ROLE.md` defines no explicit Work Rules / Coding Rules section so default orchestrator-only
 * instructions stay isolated.
 */
export function workRulesContext(params: {
  botName: string
  botHandle: string
  role: string
}): string | null {
  const workRules = extractWorkRoleRules(params.role)
  if (!workRules) return null
  return buildWorkRulesContextBlock({
    botName: params.botName,
    botHandle: params.botHandle,
    workRules,
  })
}

/**
 * The context block of work outside a worktree. A job handed over to the Bot runs in the Bot's own
 * folder as that Bot, so it gets the whole `ROLE.md`. Everything else gets only the work rules,
 * also the work that job sends on, which keeps the job's source but has it as its parent.
 */
export function plainWorkContext(
  request: Pick<BotRequest, 'source' | 'workspace' | 'parentRequestId'>,
  params: { botName: string; botHandle: string; role: string },
): string | null {
  const handedOver =
    request.source.kind === 'handoff' && request.workspace === true && !request.parentRequestId
  return handedOver ? handedOverJobContext(params) : workRulesContext(params)
}

/** The whole role for a job handed over to a Bot; `null` for a Bot without one. */
function handedOverJobContext(params: {
  botName: string
  botHandle: string
  role: string
}): string | null {
  if (!params.role) return null
  return [
    WORK_RULES_OPEN_TAG,
    `You are Kettu Bot "${params.botName}" (@${params.botHandle}), working on one job that was handed over to you. This session is that job alone, and your last message is the answer that goes back.`,
    'Do the job as your role below says, within your granted permissions. Your owner does not read along: where the role has you settle something with them first, go by the job and your memory, and name in the answer what stays open.',
    `\n${ROLE_HEADING}\n${params.role}`,
    WORK_RULES_CLOSE_TAG,
  ].join('\n')
}

/**
 * Adapts a Bot work context payload for a non-worktree session: keeps `<kettu-bot-work-rules>`
 * intact, downgrades a `<kettu-bot-work>` block that embeds an explicit `## Work rules (from ROLE.md)`
 * section into `<kettu-bot-work-rules>` (stripping worktree and `report_delivery` instructions),
 * and drops worktree-only payloads that carry no explicit work rules.
 */
export function nonWorktreeBotWorkContext(
  text: string | null | undefined,
  fallback?: { botName?: string; botHandle?: string },
): string | null {
  if (typeof text !== 'string') return null
  const normalized = text.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return null
  if (isBotWorkRulesContext(normalized)) return normalized
  if (isLegacyBotWorkRoleContext(normalized)) {
    const closeIdx = normalized.lastIndexOf('</kettu-bot-work>')
    const body = closeIdx >= 0 ? normalized.slice(0, closeIdx) : normalized
    const match = LEGACY_BOT_WORK_ROLE_HEADING_RE.exec(body)
    if (!match) return null
    const role = body.slice(match.index + match[0].length).trim()
    const headerMatch = LEGACY_BOT_WORK_HEADER_RE.exec(normalized)
    const botName = headerMatch?.[1] ?? fallback?.botName ?? 'Bot'
    const botHandle = headerMatch?.[2] ?? fallback?.botHandle ?? 'bot'
    return workRulesContext({ botName, botHandle, role })
  }
  if (!normalized.startsWith('<kettu-bot-work>')) return null
  const closeIdx = normalized.lastIndexOf('</kettu-bot-work>')
  const body = closeIdx >= 0 ? normalized.slice(0, closeIdx) : normalized
  const marker = `\n${WORK_RULES_HEADING}\n`
  const startIdx = body.indexOf(marker)
  if (startIdx < 0) return null
  const afterStart = body.slice(startIdx + marker.length)
  const deliveryIdx = afterStart.indexOf(`\n${DELIVERY_RULES_HEADING}\n`)
  const workRules = (deliveryIdx >= 0 ? afterStart.slice(0, deliveryIdx) : afterStart).trim()
  if (!workRules) return null
  const headerMatch = MODERN_BOT_WORK_HEADER_RE.exec(normalized)
  const botName = headerMatch?.[1] ?? fallback?.botName ?? 'Bot'
  const botHandle = headerMatch?.[2] ?? fallback?.botHandle ?? 'bot'
  return buildWorkRulesContextBlock({ botName, botHandle, workRules })
}

/**
 * Whether `text` is a legacy pre-#6628 `<kettu-bot-work>` block that embedded the main Bot's raw
 * `ROLE.md` under `## Role instructions (ROLE.md)` instead of extracted delivery rules.
 */
export function isLegacyBotWorkRoleContext(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed.startsWith('<kettu-bot-work>')) return false
  if (trimmed.includes(`\n${DELIVERY_RULES_HEADING}\n`)) return false
  return LEGACY_BOT_WORK_ROLE_HEADING_RE.test(trimmed)
}

/**
 * Upgrades a legacy pre-#6628 `<kettu-bot-work>` payload (such as a persisted remote work session's
 * `record.botContext`) by removing the verbatim `## Role instructions (ROLE.md)` section and
 * retaining only extracted work/delivery rules. Non-legacy payloads are returned unchanged.
 */
export function sanitizeLegacyBotWorkContext(
  text: string,
  fallback?: { botName?: string; botHandle?: string; branch?: string | null },
): string {
  if (!isLegacyBotWorkRoleContext(text)) return text
  const normalized = text.replace(/\r\n?/g, '\n').trim()
  const closeIdx = normalized.lastIndexOf('</kettu-bot-work>')
  const body = closeIdx >= 0 ? normalized.slice(0, closeIdx) : normalized
  const match = LEGACY_BOT_WORK_ROLE_HEADING_RE.exec(body)
  if (!match) return text
  const roleStart = match.index + match[0].length
  const role = body.slice(roleStart).trim()

  const headerMatch = LEGACY_BOT_WORK_HEADER_RE.exec(normalized)
  const botName = headerMatch?.[1] ?? fallback?.botName
  const botHandle = headerMatch?.[2] ?? fallback?.botHandle
  const branch = headerMatch?.[3] ?? fallback?.branch ?? null
  if (botName && botHandle) {
    return deliveryContext({ botName, botHandle, branch, role })
  }
  const prefix = body.slice(0, match.index).trimEnd()
  const workRules = extractWorkRoleRules(role)
  const deliveryRules = extractWorkDeliveryRules(role)
  return [
    prefix,
    workRules ? `\n${WORK_RULES_HEADING}\n${workRules}` : '',
    deliveryRules ? `\n${DELIVERY_RULES_HEADING}\n${deliveryRules}` : '',
    '</kettu-bot-work>',
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * The worker instructions a Bot worktree session gets ahead of its assigned task: executor
 * boundaries, read-only no-change handling, explicit work/coding rules, and conditional
 * code-change check/delivery steps. Coordinator/triage directives from `ROLE.md` are never
 * inherited here.
 */
export function deliveryContext(params: {
  botName: string
  botHandle: string
  branch: string | null
  role: string
}): string {
  const workRules = extractWorkRoleRules(params.role)
  const deliveryRules = extractWorkDeliveryRules(params.role)
  return [
    '<kettu-bot-work>',
    `You are an execution work session running a task dispatched by Kettu Bot "${params.botName}" (@${params.botHandle}) in an isolated git worktree${params.branch ? ` on branch ${params.branch}` : ''}.`,
    "Execute the assigned task directly in this workspace, following the task prompt, the project's own rules, and your granted permissions. Do not act as the Bot's main coordinator, do not triage or re-dispatch this task to another session, and do not start sub-sessions unless the assigned task explicitly asks you to.",
    `If the assigned task is read-only, investigative, or requires no code changes, do not edit files, do not commit, and do not call ${REPORT_DELIVERY}; return your findings directly and Kettu will remove the unchanged worktree.`,
    deliveryRules || workRules
      ? 'Only if the assigned task changes code or files: keep every change in this worktree and commit it. Before delivering, run the checks named in the task or the delivery rules below (when none are named, run the type check, the tests related to your change, and the build that this project has). When a check fails, do not deliver: keep fixing, or say where you are stuck.'
      : 'Only if the assigned task changes code or files: keep every change in this worktree and commit it. Before delivering, run the checks named in the task (when none are named, run the type check, the tests related to your change, and the build that this project has). When a check fails, do not deliver: keep fixing, or say where you are stuck.',
    `Once the checks pass for a code change, call ${REPORT_DELIVERY} once with a one-line summary of what was done, the checks you ran with their results, how long they took, the git delivery workflow rule for this project in one line (pass null when rules only cover tests, builds, or reviews, ask to wait for manual user merge, or the task says not to push or merge), and the git delivery steps that rule asks for (push, pr, ci, merge) in order. Its answer tells you what to do next.`,
    'When no delivery rule applies to this project, leave the change committed in the worktree, do not push it, and stop: the user chooses. Pushing, opening pull requests, and merging use the user’s own git and gh, within your level; Kettu removes the worktree after the merge.',
    workRules ? `\n${WORK_RULES_HEADING}\n${workRules}` : '',
    deliveryRules ? `\n${DELIVERY_RULES_HEADING}\n${deliveryRules}` : '',
    '</kettu-bot-work>',
  ]
    .filter(Boolean)
    .join('\n')
}
