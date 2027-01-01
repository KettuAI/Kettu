// What a step's agent is told: the first message of its session, the messages when it is sent
// back or reminded, and the facts it picks from. Agents read these, so they are English whatever
// the user's language.

import {
  DELIVERABLE_DETAIL_CHARS,
  DELIVERABLE_PATH_CHARS,
  DELIVERABLE_TITLE_CHARS,
  DELIVERABLE_URL_CHARS,
  MAX_STEP_DELIVERABLES,
  REPORT_NOTE_CHARS,
  stepIndex,
  stepModeOf,
  type StepDeliverable,
  type StepInputAttachment,
  type WorkflowOutcome,
  type WorkflowStep,
} from '@shared/workflow'
import { SERVICE_NAME } from '../service-name'
import { askUserText, lastReportBlock, questionIn, WAIT_FIELD } from './ask-user'
import { stepOf } from './graph'
import { isLeftOut, landing } from './left-out'
import type { RoundRecord, TaskRecord } from './model'
import { cutText } from '@shared/whole-text'

export const REPORT_TOOL = 'report_step'
export const PICK_TOOL = 'pick_step_agents'
/** 远端步骤在回复末尾输出结构化回报块时使用的代码块语言标识。 */
export const REMOTE_REPORT_FENCE = 'kettu-step-report'

const STOP_ON_USER_REQUEST =
  'If the user asks you to stop, stop immediately, reply briefly to acknowledge, do not report the step, and do not continue working.'

const NOTE_FIRST =
  'Let the first sentence of `note` say in brief, in the language the user writes in, what this ' +
  'step made or found: the user is shown it on its own.'

/** What every step session is told about how the flow works, once. */
const HOW =
  `Kettu moves the task along the workflow; you never start, skip or end steps yourself. When your ` +
  `step is done, call \`${REPORT_TOOL}\` of the \`${SERVICE_NAME}\` MCP server with one of the ` +
  `outcomes below and what the step hands in. Kettu checks the report and refuses it with what ` +
  `to fix when something is missing; fix it and report again. Do not end your turn before your ` +
  `report is accepted. ${NOTE_FIRST} When the step made something for the user beyond its document, such as an ` +
  `installer or a build sent to a store, pass it in \`deliverables\`, so the user finds it when ` +
  `the task ends. ` +
  askUserText(`call \`${REPORT_TOOL}\` with only \`${WAIT_FIELD}\`, your question,`) +
  ` ${STOP_ON_USER_REQUEST}`

/** 交互式步骤（interactive: true）的流程说明：允许与用户自由多轮对话，待用户确认后再上报。 */
const HOW_INTERACTIVE =
  `Kettu moves the task along the workflow; you never start, skip or end steps yourself. ` +
  `This step is interactive and supports normal multi-turn conversation with the user in this ` +
  `session. Reply normally and end your turn whenever you need the user's feedback, edits or ` +
  `confirmation — Kettu keeps this step and session alive while waiting for the user, so do not ` +
  `abuse blocking question cards just to keep the session open. Only after the user confirms this ` +
  `step is complete and ready to move on, call \`${REPORT_TOOL}\` of the \`${SERVICE_NAME}\` MCP ` +
  `server with one of the outcomes below and what the step hands in. Kettu checks the report and ` +
  `refuses it with what to fix when something is missing; fix it and report again. ` +
  `${NOTE_FIRST} When the step ` +
  `made something for the user beyond its document, such as an installer or a build sent to a ` +
  `store, pass it in \`deliverables\`, so the user finds it when the task ends. ` +
  STOP_ON_USER_REQUEST

function howText(step: WorkflowStep): string {
  return stepModeOf(step) === 'collab' || step.interactive === true ? HOW_INTERACTIVE : HOW
}

export interface ResolvedStepAttachment {
  /** Readable path on the executing host, or `null` to omit an unreachable coordinator-local path. */
  path?: string | null
  /** Optional UTF-8 text embedded directly when the executing host cannot read a local path. */
  text?: string | null
  /** Optional short note when neither a host-readable path nor inline text is available. */
  note?: string | null
}

export type StepAttachmentResolver = (
  attachment: StepInputAttachment,
) => ResolvedStepAttachment | string | null | undefined

export interface StepPromptOptions {
  resolveAttachment?: StepAttachmentResolver
}

function formatFencedText(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  return `${fence}\n${body}\n${fence}`
}

function formatAttachmentsContext(
  attachments: readonly StepInputAttachment[] | undefined,
  resolveAttachment?: StepAttachmentResolver,
): string | null {
  if (!attachments || attachments.length === 0) return null
  const lines = attachments.map((att) => {
    const raw = resolveAttachment?.(att)
    const resolved: ResolvedStepAttachment | null =
      typeof raw === 'string' ? { path: raw } : raw && typeof raw === 'object' ? raw : null
    const resolvedPath = resolved && 'path' in resolved ? resolved.path || null : att.path || null
    const inlineText =
      typeof resolved?.text === 'string' && resolved.text.length > 0 ? resolved.text : null
    const note =
      typeof resolved?.note === 'string' && resolved.note.trim() ? resolved.note.trim() : null
    const header = resolvedPath
      ? `- [${att.kind}] ${att.name} (\`${resolvedPath}\`)`
      : (() => {
          const meta = [att.mimeType, note].filter(Boolean).join('; ')
          return `- [${att.kind}] ${att.name}${meta ? ` (${meta})` : ''}`
        })()
    if (!inlineText) return header
    const indented = formatFencedText(inlineText)
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n')
    return `${header}\n${indented}`
  })
  return `Attachments:\n${lines.join('\n')}`
}

function arrowText(task: TaskRecord, step: WorkflowStep, outcome: WorkflowOutcome): string {
  if (outcome.end === 'done') return 'ends the task as done'
  if (outcome.end === 'dropped') return 'ends the task without doing it'
  const named = (ids: readonly string[]) =>
    ids.map((id) => `"${stepOf(task.workflow, id)?.name ?? id}"`).join(' and ')
  const names = named(outcome.to)
  const leftOut = named(outcome.to.filter((id) => isLeftOut(task, id)))
  const back = outcome.to.some(
    (id) => stepIndex(task.workflow, id) <= stepIndex(task.workflow, step.id),
  )
  if (back) {
    return leftOut
      ? `goes back to ${names}, but the user left ${leftOut} out, so nobody changes anything there`
      : `sends the work back to ${names}; say in the note what must change`
  }
  const starts = leftOut ? landing(task.workflow, task.skipped ?? [], outcome.to) : outcome.to
  const next =
    starts.length === 0
      ? 'ends the task'
      : `${starts.length > 1 ? 'starts' : 'goes on to'} ${named(starts)}${starts.length > 1 ? ' at once' : ''}`
  return leftOut ? `${next}, since the user left ${leftOut} out` : next
}

function handInText(step: WorkflowStep): string {
  switch (step.handIn) {
    case 'document':
      return (
        'Write your result as a document artifact with `create_artifact_from_type` (type ' +
        '`document`), or a new version of the one you wrote before, and pass its id as ' +
        '`artifact_id`. Only a document this session wrote during this step counts.'
      )
    case 'note':
      return 'Say in `note` what you did and how you checked it.'
    case 'outcome':
      return 'Your outcome is the conclusion; add a `note` with your reasons.'
  }
}

/** The rounds before `round` that handed something in, latest of each step only. */
function earlier(task: TaskRecord, round: RoundRecord): RoundRecord[] {
  const latest = new Map<string, RoundRecord>()
  for (const other of task.rounds) {
    if (other.id === round.id || other.state !== 'done' || other.outcome === null) continue
    if (other.stepId === round.stepId && other.n >= round.n) continue
    latest.set(other.stepId, other)
  }
  return [...latest.values()].sort(
    (a, b) => stepIndex(task.workflow, a.stepId) - stepIndex(task.workflow, b.stepId),
  )
}

/** Collects all attachments visible to `round`'s prompt (its own input plus earlier completed steps). */
export function collectPromptAttachments(
  task: TaskRecord,
  round: RoundRecord,
): StepInputAttachment[] {
  const out: StepInputAttachment[] = []
  for (const prev of earlier(task, round)) {
    if (prev.userInput?.attachments?.length) out.push(...prev.userInput.attachments)
  }
  if (round.userInput?.attachments?.length) out.push(...round.userInput.attachments)
  return out
}

function earlierText(
  task: TaskRecord,
  round: RoundRecord,
  resolveAttachment?: StepAttachmentResolver,
): string | null {
  const rounds = earlier(task, round)
  const lines = rounds.map((r) => {
    const step = stepOf(task.workflow, r.stepId)
    const parts = [`- ${step?.name ?? r.stepId}: ${r.outcome}`]
    if (r.changed) {
      parts[0] += `, as the user decided; its own report said "${r.changed.from}"`
      if (r.changed.note) {
        parts.push(`  The user on this: ${r.changed.note.replace(/\n/g, '\n  ')}`)
      }
    }
    if (r.document) {
      parts.push(
        `  Document "${r.document.title}" (\`${r.document.artifactId}\`, version ${r.document.version}); read it with \`read_artifact\`.`,
      )
    }
    if (r.userInput?.choice) parts.push(`  Choice: ${r.userInput.choice}`)
    if (r.note) parts.push(`  Note: ${r.note.replace(/\n/g, '\n  ')}`)
    const attText = formatAttachmentsContext(r.userInput?.attachments, resolveAttachment)
    if (attText) parts.push(`  ${attText.replace(/\n/g, '\n  ')}`)
    if (isLeftOut(task, r.stepId)) parts.push(`  ${LEFT_OUT}`)
    return parts.join('\n')
  })
  for (const step of task.workflow.steps.slice(0, stepIndex(task.workflow, round.stepId))) {
    if (!isLeftOut(task, step.id) || rounds.some((r) => r.stepId === step.id)) continue
    lines.push(`- ${step.name}: ${LEFT_OUT}`)
  }
  return lines.length > 0 ? lines.join('\n') : null
}

const LEFT_OUT =
  'left out by the user, who decided that it is not done. Do not do its work yourself and do not ' +
  'hold it against the task.'

function sentBackText(task: TaskRecord, round: RoundRecord): string | null {
  const back = round.sentBack
  if (!back) return null
  const sender = stepOf(task.workflow, back.stepId)
  const from = sender?.name ?? back.stepId
  // An agent's step whose outcome the user chose anew: they may do so past the arrow's limit.
  const changed = back.by === 'person' && sender?.by === 'agent' && back.stepId !== round.stepId
  const who = back.by === 'person' ? 'The user' : `The step "${from}"`
  const lines = [
    changed
      ? `The user wants this step done again, after the step "${from}" was already done.`
      : `${who} sent this step back (${back.count} of ${back.limit} times on this arrow).`,
  ]
  if (back.note) lines.push(`What must change:\n${back.note}`)
  if (back.comments.length > 0) {
    lines.push('Open comments on your document:\n' + back.comments.map((c) => `- ${c}`).join('\n'))
  }
  lines.push(
    changed && !back.note && back.comments.length === 0
      ? 'They did not say what must change. Check your work against the task and what the later ' +
          'steps found, make it better, then report again.'
      : 'Address every point, then report again.',
  )
  return lines.join('\n\n')
}

function userInputText(
  round: RoundRecord,
  resolveAttachment?: StepAttachmentResolver,
): string | null {
  const blocks = [
    round.retryNote ?? '',
    formatAttachmentsContext(round.userInput?.attachments, resolveAttachment) ?? '',
  ].filter(Boolean)
  return blocks.length > 0 ? blocks.join('\n\n') : null
}

function roundContextSections(
  task: TaskRecord,
  round: RoundRecord,
  resolveAttachment?: StepAttachmentResolver,
): string[] {
  const sections: string[] = []
  const before = earlierText(task, round, resolveAttachment)
  if (before) sections.push(`## Earlier steps\n\n${before}`)
  if (task.notes.length > 0) {
    sections.push(
      '## Notes from the user\n\n' + task.notes.map((note) => `- ${note.text}`).join('\n'),
    )
  }
  const back = sentBackText(task, round)
  if (back) sections.push(`## Sent back\n\n${back}`)
  const fromUser = userInputText(round, resolveAttachment)
  if (fromUser) sections.push(`## From the user\n\n${fromUser}`)
  return sections
}

function whereText(round: RoundRecord, folder: string, branch: string | null): string {
  const lines = [`You work in \`${folder}\`${branch ? ` on the branch \`${branch}\`` : ''}.`]
  if (branch) {
    lines.push(
      'Commit what you change on this branch before you report; do not switch branches, push or ' +
        'open pull requests unless your step says so.',
    )
  }
  if (round.merge && (round.merge.conflicts.length > 0 || round.merge.lanes.length > 0)) {
    if (round.merge.conflicts.length > 0) {
      lines.push(
        'Kettu is merging the parallel branches into this folder. These files conflict: ' +
          round.merge.conflicts.map((file) => `\`${file}\``).join(', ') +
          '. Resolve the conflicts, keeping what both branches meant, and commit the merge before ' +
          'anything else; Kettu refuses your report until the merge is committed.',
      )
    } else {
      lines.push(
        'Kettu is merging the parallel branches into this folder, and an uncommitted merge is ' +
          'still in progress. Review and commit the merge before anything else; Kettu refuses ' +
          'your report until the merge is committed.',
      )
    }
  }
  return lines.join(' ')
}

function stepConstraintsText(step: WorkflowStep): string | null {
  const lines: string[] = []
  if (step.permission === 'read-only') {
    lines.push(
      'This step is constrained to read-only access: inspect and analyze without editing files or running mutating commands.',
    )
  }
  if (step.allowedPaths && step.allowedPaths.length > 0) {
    lines.push(
      'File edit allowlist (keep all file modifications strictly within these paths): ' +
        step.allowedPaths.map((entry) => `\`${entry}\``).join(', '),
    )
  }
  return lines.length > 0 ? lines.join('\n') : null
}

/** The first message of a step's session. */
export function stepPrompt(
  task: TaskRecord,
  round: RoundRecord,
  where: { folder: string; branch: string | null },
  options?: StepPromptOptions,
): string {
  const step = stepOf(task.workflow, round.stepId)!
  const n = stepIndex(task.workflow, step.id) + 1
  const sections: string[] = [
    `You are doing one step of a task that Kettu runs through the workflow "${task.workflow.name}". ${howText(step)}`,
    `## The task\n\n${task.text}`,
    `## Your step: ${step.name} (step ${n} of ${task.workflow.steps.length})\n\n${step.prompt.trim()}`,
    `## What you hand in\n\n${handInText(step)}`,
    '## Outcomes\n\n' +
      step.outcomes.map((o) => `- "${o.name}" ${arrowText(task, step, o)}.`).join('\n') +
      (step.youReview
        ? '\n\nThe user reviews what you hand in before the task goes on, and may send it back.'
        : ''),
  ]
  const constraints = stepConstraintsText(step)
  if (constraints) sections.push(`## Scope constraints\n\n${constraints}`)
  const before = earlierText(task, round, options?.resolveAttachment)
  if (before) sections.push(`## Earlier steps\n\n${before}`)
  if (step.reviewOf.length > 0) {
    const names = step.reviewOf.map((id) => `"${stepOf(task.workflow, id)?.name ?? id}"`).join(', ')
    sections.push(`## What you review\n\nThe work of ${names}. Do not change it yourself.`)
  }
  if (task.notes.length > 0) {
    sections.push(
      '## Notes from the user\n\n' + task.notes.map((note) => `- ${note.text}`).join('\n'),
    )
  }
  const back = sentBackText(task, round)
  if (back) sections.push(`## Sent back\n\n${back}`)
  const fromUser = userInputText(round, options?.resolveAttachment)
  if (fromUser) sections.push(`## From the user\n\n${fromUser}`)
  sections.push(`## Where you work\n\n${whereText(round, where.folder, where.branch)}`)
  return sections.join('\n\n')
}

/** What a session that worked on a step before is sent when the step starts again in it. */
export function againPrompt(
  task: TaskRecord,
  round: RoundRecord,
  where: { folder: string; branch: string | null },
  options?: StepPromptOptions,
): string {
  const step = stepOf(task.workflow, round.stepId)!
  const constraints = stepConstraintsText(step)
  const parts = [
    `The step "${step.name}" starts again (round ${round.n}). ${howText(step)}`,
    ...(constraints ? [`## Scope constraints\n\n${constraints}`] : []),
    ...roundContextSections(task, round, options?.resolveAttachment),
    `## Where you work\n\n${whereText(round, where.folder, where.branch)}`,
  ]
  return parts.join('\n\n')
}

/** Sent once when a step's turn ended without the call it owes. */
export function reminderPrompt(picking: boolean): string {
  return picking
    ? `Your report was accepted, but you have not picked who does the next steps. Call \`${PICK_TOOL}\` with a pick for each step the report's result listed.`
    : `Your step is not reported yet. If it is done, call \`${REPORT_TOOL}\` now with an outcome and what the step hands in; if it is not, finish it first. If you wait for the user, call it with only \`${WAIT_FIELD}\`, your question, and end your turn: the step then stays open until they reply. Kettu stops the task for the user if this turn also ends without a report.`
}

/** Sent when the user resumes a step they had stopped or spoken into. */
export function continueHeldPrompt(picking: boolean, interactive = false): string {
  if (picking) {
    return (
      `The user wants you to keep going with this step. Your report was already accepted; ` +
      `pick up from where you stopped and call \`${PICK_TOOL}\` with a pick for each remaining step.`
    )
  }
  return interactive
    ? `The user wants you to keep going with this interactive step. Pick up from where you stopped and continue collaborating with the user; call \`${REPORT_TOOL}\` only after the user confirms this step is done.`
    : `The user wants you to keep going with this step. Pick up from where you stopped, finish the step, and call \`${REPORT_TOOL}\` when it is done.`
}

/** Sent when the user retries a step whose turn a used-up plan limit stopped. */
export function carryOnPrompt(picking: boolean, interactive = false): string {
  if (picking) return reminderPrompt(true)
  return interactive
    ? `Carry on with this interactive step from where you stopped and continue collaborating with the user; call \`${REPORT_TOOL}\` only after the user confirms this step is done.`
    : `Carry on with the step from where you stopped, then call \`${REPORT_TOOL}\`.`
}

/**
 * Sent to a step that was working when the host restarted; `owed` are the steps it still picks
 * for, when its report was accepted already.
 */
export function resumePrompt(owed: readonly string[] | null, interactive = false): string {
  if (owed) {
    return (
      `Kettu restarted after it accepted your report, before you picked who does the next steps. ` +
      `Call \`${PICK_TOOL}\` with a pick for each of these steps: ` +
      `${owed.map((id) => `"${id}"`).join(', ')}. Do not report the step again.`
    )
  }
  if (interactive) {
    return (
      `Kettu restarted while you worked on this interactive step. Check where you stopped and ` +
      `continue your reply or discussion with the user. Do not call \`${REPORT_TOOL}\` until the ` +
      `user confirms this step is done.`
    )
  }
  return (
    `Kettu restarted while you worked on this step. Check where you stopped, finish the step and ` +
    `call \`${REPORT_TOOL}\`.`
  )
}

/** A note the user added for the steps of the task. */
export function notePrompt(text: string): string {
  return `A note from the user for this task, to keep in mind from now on:\n\n${text}`
}

/** How a step that reports in its reply asks the user. */
const ASK_IN_REPLY =
  `end your reply with a \`${REMOTE_REPORT_FENCE}\` block that holds only ` +
  `\`{ "${WAIT_FIELD}": "Your question" }\``

/** 远端步骤通用的结构化回报格式说明。 */
function remoteHowText(step: WorkflowStep, coordinatorName: string): string {
  const outcomes = step.outcomes.map((o) => `"${o.name}"`).join(', ')
  const docField =
    step.handIn === 'document'
      ? `,\n  "document": { "title": "Short document title", "content": "Full markdown document" }`
      : ''
  const interactiveGuidance =
    stepModeOf(step) === 'collab' || step.interactive === true
      ? ` This step is interactive and supports normal multi-turn conversation with the user in this ` +
        `session: reply normally and end your turn whenever you need feedback or confirmation ` +
        `(do not abuse blocking question cards just to keep the session open), and only include ` +
        `the \`${REMOTE_REPORT_FENCE}\` block after the user confirms this step is done.`
      : ''
  return (
    `This workflow is coordinated by Kettu on "${coordinatorName}"; do not call \`${REPORT_TOOL}\` ` +
    `on this host.${interactiveGuidance} When your step is done, end your reply with a fenced \`${REMOTE_REPORT_FENCE}\` ` +
    `JSON block so the coordinator can verify and advance the workflow:\n\n` +
    '```' +
    REMOTE_REPORT_FENCE +
    '\n{\n' +
    `  "outcome": ${outcomes.length > 0 ? `<one of ${outcomes}>` : '"done"'},\n` +
    `  "note": "What you did and how you verified it"${docField}\n` +
    '}\n```\n\n' +
    `${NOTE_FIRST} Optional: include \`"deliverables": [{ "title": "...", "detail": "...", "path": "..." }]\` ` +
    `(or \`"url": "https://..."\`) for files or links you produced beyond the document. ` +
    askUserText(ASK_IN_REPLY) +
    ` ${STOP_ON_USER_REQUEST}`
  )
}

function remoteHandInText(step: WorkflowStep): string {
  switch (step.handIn) {
    case 'document':
      return (
        'Include a `"document": { "title": "...", "content": "..." }` object inside your ' +
        `\`${REMOTE_REPORT_FENCE}\` block with the complete Markdown document. The coordinator ` +
        'saves it as a document artifact for review and later steps.'
      )
    case 'note':
      return `Explain in \`"note"\` inside your \`${REMOTE_REPORT_FENCE}\` block what you did and how you verified it.`
    case 'outcome':
      return `Choose one of the outcomes below in \`"outcome"\` and explain your reasoning in \`"note"\`.`
  }
}

/** 远端步骤的首条启动提示词。 */
export function remoteStepPrompt(
  task: TaskRecord,
  round: RoundRecord,
  where: { hostName: string; coordinatorName: string; folder: string | null },
  options?: StepPromptOptions,
): string {
  const step = stepOf(task.workflow, round.stepId)!
  const n = stepIndex(task.workflow, step.id) + 1
  const sections: string[] = [
    `You are doing one remote step on host "${where.hostName}" for the workflow "${task.workflow.name}".`,
    remoteHowText(step, where.coordinatorName),
    `## The task\n\n${task.text}`,
    `## Your step: ${step.name} (step ${n} of ${task.workflow.steps.length})\n\n${step.prompt.trim()}`,
    `## What you hand in\n\n${remoteHandInText(step)}`,
    '## Outcomes\n\n' +
      step.outcomes.map((o) => `- "${o.name}" ${arrowText(task, step, o)}.`).join('\n') +
      (step.youReview
        ? '\n\nThe user reviews what you hand in on the coordinator host before the task goes on, and may send it back.'
        : ''),
  ]
  const before = earlierText(task, round, options?.resolveAttachment)
  if (before) sections.push(`## Earlier steps\n\n${before}`)
  if (step.reviewOf.length > 0) {
    const names = step.reviewOf.map((id) => `"${stepOf(task.workflow, id)?.name ?? id}"`).join(', ')
    sections.push(`## What you review\n\nThe work of ${names}. Do not change it yourself.`)
  }
  if (task.notes.length > 0) {
    sections.push(
      '## Notes from the user\n\n' + task.notes.map((note) => `- ${note.text}`).join('\n'),
    )
  }
  const back = sentBackText(task, round)
  if (back) sections.push(`## Sent back\n\n${back}`)
  const fromUser = userInputText(round, options?.resolveAttachment)
  if (fromUser) sections.push(`## From the user\n\n${fromUser}`)
  sections.push(
    `## Where you work\n\n` +
      (where.folder
        ? `You work on host "${where.hostName}" in \`${where.folder}\`.`
        : `You work on host "${where.hostName}".`),
  )
  return sections.join('\n\n')
}

/** Follow-up message when reusing a remote step session for another round. */
export function remoteAgainPrompt(
  task: TaskRecord,
  round: RoundRecord,
  where: { hostName: string; coordinatorName: string; folder: string | null },
  options?: StepPromptOptions,
): string {
  const step = stepOf(task.workflow, round.stepId)!
  const parts = [
    `The remote step "${step.name}" starts again (round ${round.n}) on host "${where.hostName}".`,
    remoteHowText(step, where.coordinatorName),
    ...roundContextSections(task, round, options?.resolveAttachment),
    `## Where you work\n\n` +
      (where.folder
        ? `You work on host "${where.hostName}" in \`${where.folder}\`.`
        : `You work on host "${where.hostName}".`),
  ]
  return parts.join('\n\n')
}

/** Shared fenced JSON report instructions for local sessions running without Kettu MCP. */
function localStructuredHowText(step: WorkflowStep): string {
  const outcomes = step.outcomes.map((o) => `"${o.name}"`).join(', ')
  const docField =
    step.handIn === 'document'
      ? `,\n  "document": { "title": "Short document title", "content": "Full markdown document" }`
      : ''
  const interactiveGuidance =
    stepModeOf(step) === 'collab' || step.interactive === true
      ? ` This step is interactive and supports normal multi-turn conversation with the user in this ` +
        `session: reply normally and end your turn whenever you need feedback or confirmation ` +
        `(do not abuse blocking question cards just to keep the session open), and only include ` +
        `the \`${REMOTE_REPORT_FENCE}\` block after the user confirms this step is done.`
      : ''
  return (
    `Kettu moves the task along the workflow; you never start, skip or end steps yourself. ` +
    `Kettu's MCP server is not attached to this session, so do not call \`${REPORT_TOOL}\`.` +
    `${interactiveGuidance} ` +
    `When your step is done, end your reply with a fenced \`${REMOTE_REPORT_FENCE}\` JSON block ` +
    `so Kettu can verify and advance the workflow:\n\n` +
    '```' +
    REMOTE_REPORT_FENCE +
    '\n{\n' +
    `  "outcome": ${outcomes.length > 0 ? `<one of ${outcomes}>` : '"done"'},\n` +
    `  "note": "What you did and how you verified it"${docField}\n` +
    '}\n```\n\n' +
    `${NOTE_FIRST} Optional: include \`"deliverables": [{ "title": "...", "detail": "...", "path": "..." }]\` ` +
    `(or \`"url": "https://..."\`) for files or links you produced beyond the document. ` +
    askUserText(ASK_IN_REPLY) +
    ` ${STOP_ON_USER_REQUEST}`
  )
}

/** First message of a local step session that reports via fenced JSON instead of MCP tools. */
export function localStructuredStepPrompt(
  task: TaskRecord,
  round: RoundRecord,
  where: { folder: string; branch: string | null },
  options?: StepPromptOptions,
): string {
  const step = stepOf(task.workflow, round.stepId)!
  const n = stepIndex(task.workflow, step.id) + 1
  const sections: string[] = [
    `You are doing one step of a task that Kettu runs through the workflow "${task.workflow.name}".`,
    localStructuredHowText(step),
    `## The task\n\n${task.text}`,
    `## Your step: ${step.name} (step ${n} of ${task.workflow.steps.length})\n\n${step.prompt.trim()}`,
    `## What you hand in\n\n${remoteHandInText(step)}`,
    '## Outcomes\n\n' +
      step.outcomes.map((o) => `- "${o.name}" ${arrowText(task, step, o)}.`).join('\n') +
      (step.youReview
        ? '\n\nThe user reviews what you hand in before the task goes on, and may send it back.'
        : ''),
  ]
  const before = earlierText(task, round, options?.resolveAttachment)
  if (before) sections.push(`## Earlier steps\n\n${before}`)
  if (step.reviewOf.length > 0) {
    const names = step.reviewOf.map((id) => `"${stepOf(task.workflow, id)?.name ?? id}"`).join(', ')
    sections.push(`## What you review\n\nThe work of ${names}. Do not change it yourself.`)
  }
  if (task.notes.length > 0) {
    sections.push(
      '## Notes from the user\n\n' + task.notes.map((note) => `- ${note.text}`).join('\n'),
    )
  }
  const back = sentBackText(task, round)
  if (back) sections.push(`## Sent back\n\n${back}`)
  const fromUser = userInputText(round, options?.resolveAttachment)
  if (fromUser) sections.push(`## From the user\n\n${fromUser}`)
  sections.push(`## Where you work\n\n${whereText(round, where.folder, where.branch)}`)
  return sections.join('\n\n')
}

/** Follow-up message when reusing a local structured-report session for another round. */
export function localStructuredAgainPrompt(
  task: TaskRecord,
  round: RoundRecord,
  where: { folder: string; branch: string | null },
  options?: StepPromptOptions,
): string {
  const step = stepOf(task.workflow, round.stepId)!
  const parts = [
    `The step "${step.name}" starts again (round ${round.n}).`,
    localStructuredHowText(step),
    ...roundContextSections(task, round, options?.resolveAttachment),
    `## Where you work\n\n${whereText(round, where.folder, where.branch)}`,
  ]
  return parts.join('\n\n')
}

/** Sent when the user resumes a structured-report or remote step they had stopped or spoken into. */
export function structuredContinueHeldPrompt(interactive = false): string {
  return interactive
    ? `The user wants you to keep going with this interactive step. Pick up from where you stopped and continue collaborating with the user; end your reply with a fenced \`${REMOTE_REPORT_FENCE}\` JSON block only after the user confirms this step is done.`
    : `The user wants you to keep going with this step. Pick up from where you stopped, finish the step, and end your reply with a fenced \`${REMOTE_REPORT_FENCE}\` JSON block when it is done.`
}

/** Carry-on prompt after a plan-limit pause for a local structured-report step session. */
export function structuredCarryOnPrompt(interactive = false): string {
  return interactive
    ? `Carry on with this interactive step from where you stopped and continue collaborating with the user; end your reply with a fenced \`${REMOTE_REPORT_FENCE}\` JSON block only after the user confirms this step is done.`
    : `Carry on with the step from where you stopped, then end your reply with a fenced \`${REMOTE_REPORT_FENCE}\` JSON block.`
}

/** Resume prompt after a host restart for a local structured-report step session. */
export function structuredResumePrompt(interactive = false): string {
  if (interactive) {
    return (
      `Kettu restarted while you worked on this interactive step. Check where you stopped and ` +
      `continue your reply or discussion with the user. Only end your reply with a fenced ` +
      `\`${REMOTE_REPORT_FENCE}\` JSON block once the user confirms this step is done.`
    )
  }
  return (
    `Kettu restarted while you worked on this step. Check where you stopped, finish the step ` +
    `and end your reply with a fenced \`${REMOTE_REPORT_FENCE}\` JSON block.`
  )
}

/** Reminder sent once when a structured-report step turn ended without a valid fenced report. */
export function remoteReminderPrompt(step: WorkflowStep, failures: readonly string[]): string {
  const outcomes = step.outcomes.map((o) => `"${o.name}"`).join(', ')
  const reasons =
    failures.length > 0
      ? `Kettu could not accept your report:\n${failures.map((f) => `- ${f}`).join('\n')}\n\n`
      : `Your step is not reported yet.\n\n`
  const docHint =
    step.handIn === 'document'
      ? `,\n  "document": { "title": "Document title", "content": "Full markdown" }`
      : ''
  return (
    `${reasons}Finish any remaining work and end your reply with a fenced \`${REMOTE_REPORT_FENCE}\` JSON block:\n\n` +
    '```' +
    REMOTE_REPORT_FENCE +
    `\n{\n  "outcome": <one of ${outcomes}>,\n  "note": "Summary of what you did and checked"${docHint}\n}\n` +
    '```\n\n' +
    `If you wait for the user instead, ${ASK_IN_REPLY}: the step then stays open until they ` +
    `reply. Kettu stops the step for the user if this turn also ends without a valid report.`
  )
}

export type ParsedRemoteStepReport =
  | {
      ok: true
      outcome: string | null
      note: string | null
      document: { title: string; content: string } | null
      deliverables: StepDeliverable[] | null
    }
  | { ok: false; reason: 'missing' | 'invalid'; detail: string }

/**
 * Whether a reply already holds the step's whole report, which then counts although its turn failed
 * after it. A block that only asks the user is none, and an interactive step ends with the user.
 */
export function holdsWholeReport(reply: string | null | undefined, interactive: boolean): boolean {
  return !interactive && questionIn(reply) === null && parseRemoteStepReport(reply ?? '').ok
}

/** 从远端会话最新回复中解析最后一个 `kettu-step-report` 结构化回报块。 */
export function parseRemoteStepReport(reply: string): ParsedRemoteStepReport {
  const lastBody = lastReportBlock(reply)
  if (lastBody === null) {
    return {
      ok: false,
      reason: 'missing',
      detail: `Missing \`${REMOTE_REPORT_FENCE}\` JSON block at the end of the reply.`,
    }
  }
  let raw: unknown
  try {
    raw = JSON.parse(lastBody.trim())
  } catch (error) {
    return {
      ok: false,
      reason: 'invalid',
      detail: `Invalid JSON in \`${REMOTE_REPORT_FENCE}\` block: ${(error as Error).message}`,
    }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      reason: 'invalid',
      detail: `The \`${REMOTE_REPORT_FENCE}\` JSON block must be an object.`,
    }
  }
  const obj = raw as Record<string, unknown>
  let outcome: string | null = null
  if (obj.outcome !== undefined && obj.outcome !== null) {
    if (typeof obj.outcome !== 'string' || obj.outcome.length > 60) {
      return { ok: false, reason: 'invalid', detail: 'outcome must be a string (up to 60 chars).' }
    }
    outcome = obj.outcome.trim() || null
  }
  let note: string | null = null
  if (obj.note !== undefined && obj.note !== null) {
    if (typeof obj.note !== 'string') {
      return { ok: false, reason: 'invalid', detail: 'note must be a string.' }
    }
    note = cutText(obj.note, REPORT_NOTE_CHARS)
  }
  let document: { title: string; content: string } | null = null
  if (obj.document !== undefined && obj.document !== null) {
    if (typeof obj.document !== 'object' || Array.isArray(obj.document)) {
      return {
        ok: false,
        reason: 'invalid',
        detail: 'document must be an object with title and content.',
      }
    }
    const doc = obj.document as Record<string, unknown>
    const title = typeof doc.title === 'string' ? doc.title.trim() : ''
    const content = typeof doc.content === 'string' ? doc.content : ''
    if (!title || !content.trim()) {
      return {
        ok: false,
        reason: 'invalid',
        detail: 'document requires non-empty title and content strings.',
      }
    }
    document = { title: cutText(title, 120), content }
  }
  let deliverables: StepDeliverable[] | null = null
  if (obj.deliverables !== undefined && obj.deliverables !== null) {
    if (!Array.isArray(obj.deliverables) || obj.deliverables.length > MAX_STEP_DELIVERABLES) {
      return {
        ok: false,
        reason: 'invalid',
        detail: `deliverables must be an array of at most ${MAX_STEP_DELIVERABLES} items.`,
      }
    }
    deliverables = []
    for (let i = 0; i < obj.deliverables.length; i++) {
      const item = obj.deliverables[i]
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        return { ok: false, reason: 'invalid', detail: `deliverables[${i}] must be an object.` }
      }
      const d = item as Record<string, unknown>
      const title = typeof d.title === 'string' ? d.title.trim() : ''
      if (!title || title.length > DELIVERABLE_TITLE_CHARS) {
        return {
          ok: false,
          reason: 'invalid',
          detail: `deliverables[${i}].title must be a non-empty string.`,
        }
      }
      const detail =
        typeof d.detail === 'string' && d.detail.trim()
          ? d.detail.trim().slice(0, DELIVERABLE_DETAIL_CHARS)
          : null
      const file = typeof d.path === 'string' && d.path.trim() ? d.path.trim() : null
      const url = typeof d.url === 'string' && d.url.trim() ? d.url.trim() : null
      if ((file === null) === (url === null)) {
        return {
          ok: false,
          reason: 'invalid',
          detail: `deliverables[${i}] needs either path or url, not both.`,
        }
      }
      if (url !== null) {
        const protocol = URL.parse(url)?.protocol
        if (url.length > DELIVERABLE_URL_CHARS || (protocol !== 'https:' && protocol !== 'http:')) {
          return {
            ok: false,
            reason: 'invalid',
            detail: `deliverables[${i}].url must be a valid http(s) URL.`,
          }
        }
        deliverables.push({ kind: 'link', title, detail, url })
      } else {
        if (file!.length > DELIVERABLE_PATH_CHARS) {
          return {
            ok: false,
            reason: 'invalid',
            detail: `deliverables[${i}].path is too long.`,
          }
        }
        deliverables.push({ kind: 'file', title, detail, path: file! })
      }
    }
  }
  return { ok: true, outcome, note, document, deliverables }
}

/**
 * Kettu's message to the agent of the conversation a task started from, when the user asks to
 * publish the workflow it wrote for that task: generalize it, then publish it by handing the text
 * to the Marketplace tools, so no file of the agent's own needs a permission. `general` says the
 * text is the general version the agent made when the user asked before.
 */
export function publishWorkflowPrompt(
  task: { id: string; title: string },
  workflow: string,
  general: boolean,
): string {
  const longest = Math.max(0, ...(workflow.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return (
    `The user wants to publish the workflow you wrote for the task "${task.title}" to the Kettu ` +
    `Marketplace; the task ran on it and ended done. ` +
    (general
      ? `This is the general version you made of it when the user asked before:`
      : `This is its workflow.yaml as the task ran it:`) +
    `\n\n${fence}yaml\n${workflow.endsWith('\n') ? workflow : `${workflow}\n`}${fence}\n\n` +
    `Make it a general version: take out this project's names and paths and the request's own ` +
    `text, give it a name and description that fit any similar requirement, and write each ` +
    `step's prompt for one. Keep its steps and arrows unless they only fit this project. Write ` +
    `no file: Kettu keeps the workflow for the task. Check it with marketplace_check, passing ` +
    `the whole general workflow.yaml as workflow and from_task "${task.id}", and fix what it ` +
    `finds. Then publish it with marketplace_publish, passing the same workflow and from_task ` +
    `and, in changes, one sentence on what you took out or changed. The user confirms the ` +
    `publish in a card.`
  )
}
