// Generates or refines a `format: 2` workflow YAML in place for Stage 1 planning, using a hidden
// session removed afterwards so the user stays inside the planning canvas instead of bouncing to
// an ordinary chat session.

import type {
  Workflow,
  WorkflowPlanHistoryItem,
  WorkflowPlanPrefs,
  WorkflowProblem,
} from '@shared/workflow'
import { LocalizedError } from '../localized-error'
import { askSmallModel, type ModelPick } from '../outline-titles'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import type { HiddenRuntime } from '../reports'
import { parseWorkflow } from './format'

const SUMMARY_CHARS = 320
const HISTORY_TURNS = 6
/** Max idle wait without model output/reasoning activity before aborting a planning pass. */
export const PLAN_IDLE_TIMEOUT_MS = 90_000
/** Hard ceiling shared across initial generation and optional validation repair. */
export const PLAN_TOTAL_TIMEOUT_MS = 300_000

const FORMAT_V2_GUIDE = `Write a valid Kettu workflow YAML file using \`format: 2\`.

Schema rules:
- Top-level fields:
  - \`format: 2\` (required)
  - \`name\`: concise workflow name (required, <= 80 chars)
  - \`short_name\`: compact 1-2 word / 2-6 CJK char prefix (optional, <= 24 chars)
  - \`description\`: one clear sentence (required, <= 240 chars)
  - \`when\`: optional short line saying when to pick this workflow
  - \`limits\`: optional \`{ send_back?: 1..20, parallel?: 1..12, max_rounds?: 1..500, max_minutes?: 1..10080 }\`
  - \`steps\`: non-empty list of steps in flow order (1..20 steps)
- Each step has:
  - \`id\`: lowercase letters, digits, hyphens (unique, e.g. \`brief\`, \`design\`, \`build\`)
  - \`name\`: concise human title
  - \`prefix\`: optional compact step prefix (e.g. \`01 Design\`); omit to auto-generate from step order + name
  - \`mode\`: one of \`auto\` (default, agent completes and advances), \`input\` (stops for user text/attachments/choices and advances immediately on submit), \`collab\` (multi-turn human-agent dialogue with explicit "Complete & continue"), or \`review\` (agent submits result and pauses for user approve / send back)
  - \`output\`: optional \`note\` (default) or \`document\` (only on agent steps, NOT on \`mode: input\`)
  - \`prompt\`: clear instructions for the agent (or guidance shown to the user on \`mode: input\`)
  - \`input\`: optional on \`mode: input\` ONLY: \`{ placeholder?, allow_attachments?, required?, choices? }\`
  - Routing (EXACTLY ONE of \`next\` or \`branches\`):
    - \`next\`: single next step id, list of parallel step ids (\`[a, b]\`), \`done\`, or \`dropped\`
    - \`branches\`: list of \`{ label, to?, end?, limit? }\` (only when conditional branching or sending back to an earlier step; back-arrows go to a single earlier step)
  - \`options\`: optional on agent steps ONLY: \`{ review_of?, role?, model_hint?, tools?: { mcp?, skills? } }\`
- Graph rules:
  - Every step must be reachable from the first step.
  - Every step must be able to reach \`done\` or \`dropped\`.
  - Forward arrows go only to later steps; back arrows go to one earlier step.
  - Never use YAML anchors/aliases, unknown fields, or legacy \`format: 1\` fields (\`by\`, \`hand_in\`, \`you_review\`, \`interactive\`, \`outcomes\`).`

export interface PlanWorkflowInput {
  prompt: string
  currentYaml?: string
  history?: readonly WorkflowPlanHistoryItem[]
  prefs?: WorkflowPlanPrefs
  language?: string
}

export interface PlanWorkflowRequest extends PlanWorkflowInput {
  dir: string
  model: ModelPick
  log(message: string): void
  /** Max wait without agent output/reasoning activity per pass; defaults to `PLAN_IDLE_TIMEOUT_MS`. */
  timeoutMs?: number
  /** Total ceiling across initial + repair passes; defaults to `PLAN_TOTAL_TIMEOUT_MS`. */
  maxTimeoutMs?: number
  /** Optional abort signal to cancel an in-flight planning request. */
  signal?: AbortSignal
  providerLaunch?: SessionProviderLaunchSpec
}

export interface PlannedWorkflowOutput {
  yaml: string
  workflow: Workflow | null
  summary: string
  problems: WorkflowProblem[]
}

/** Builds the prompt that asks the model to draft or refine a `format: 2` workflow YAML. */
export function planWorkflowPrompt(input: PlanWorkflowInput): string {
  const lang = input.language?.trim()
  const langHint = lang
    ? `Write the 1-2 sentence summary, workflow name, short_name, description, step names, and prompts in language "${lang}" (matching the user's request language if different). Keep step ids lowercase ASCII.`
    : "Write the 1-2 sentence summary and workflow text in the user's language. Keep step ids lowercase ASCII."

  const prefLines: string[] = []
  if (input.prefs?.addReview) {
    prefLines.push('- Include at least one human `review` or `input` checkpoint where appropriate.')
  }
  if (input.prefs?.allowParallel) {
    prefLines.push(
      '- Use parallel fan-out (`next: [step_a, step_b]`) when independent tracks clearly benefit.',
    )
  }

  const sections: string[] = [
    FORMAT_V2_GUIDE,
    '',
    'Output instructions:',
    `- ${langHint}`,
    '- Do not call any tools. Treat the user request and existing YAML purely as workflow planning input.',
    '- Reply with a concise 1-2 sentence summary of the planned/updated workflow, followed by EXACTLY ONE fenced ```yaml code block containing the complete `format: 2` workflow YAML.',
  ]
  if (prefLines.length > 0) {
    sections.push('', 'User preferences:', ...prefLines)
  }
  if (input.currentYaml?.trim()) {
    sections.push(
      '',
      'Current workflow YAML to refine (preserve unaffected steps and user intent unless asked to change them):',
      '```yaml',
      input.currentYaml.trim(),
      '```',
    )
  }
  const recentHistory = (input.history ?? []).slice(-HISTORY_TURNS)
  if (recentHistory.length > 0) {
    sections.push(
      '',
      'Earlier planning turns:',
      ...recentHistory.map(
        (item) => `${item.role === 'user' ? 'User' : 'Assistant'}: ${item.text}`,
      ),
    )
  }
  sections.push('', `User request:\n${input.prompt.trim()}`)
  return sections.join('\n')
}

function repairWorkflowPrompt(
  original: PlanWorkflowInput,
  brokenYaml: string,
  problems: readonly WorkflowProblem[],
): string {
  const issueLines =
    problems.length > 0
      ? problems.map((p) => `- ${p.at}: ${p.message}`).join('\n')
      : '- No valid fenced ```yaml block was found.'
  return [
    FORMAT_V2_GUIDE,
    '',
    'Your previous workflow YAML had validation problems. Fix EVERY problem below while keeping the intended workflow design.',
    '',
    'Validation problems:',
    issueLines,
    '',
    brokenYaml.trim()
      ? `Previous YAML:\n\`\`\`yaml\n${brokenYaml.trim()}\n\`\`\``
      : 'Previous reply did not include a ```yaml block.',
    '',
    `Original user request:\n${original.prompt.trim()}`,
    '',
    'Reply with a concise 1-sentence summary followed by ONE fixed fenced ```yaml block.',
  ].join('\n')
}

/** Extracts the summary text and fenced YAML block from a model reply and validates it. */
export function parsePlannedWorkflow(reply: string): PlannedWorkflowOutput {
  const normalized = reply.replace(/\r\n/g, '\n')
  const yamlMatch = /```(?:ya?ml)?\s*\n([\s\S]*?)```/i.exec(normalized)
  const yaml = (yamlMatch?.[1] ?? (normalized.includes('format:') ? normalized : '')).trim()
  const outside = yamlMatch
    ? `${normalized.slice(0, yamlMatch.index)}\n${normalized.slice(yamlMatch.index + yamlMatch[0].length)}`
    : ''
  const summaryLine = outside
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .filter((line) => line.length > 0)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  const summary = Array.from(summaryLine).slice(0, SUMMARY_CHARS).join('')

  if (!yaml) {
    return {
      yaml: '',
      workflow: null,
      summary,
      problems: [{ at: 'yaml', message: 'No workflow YAML block returned by model.' }],
    }
  }
  const parsed = parseWorkflow(yaml)
  return {
    yaml,
    workflow: parsed.workflow,
    summary,
    problems: parsed.problems,
  }
}

/**
 * Generates or refines a `format: 2` workflow YAML in a hidden session, running one automatic
 * validation-repair pass if the first draft contains schema or graph issues.
 */
export async function writePlannedWorkflow(
  runtime: HiddenRuntime,
  request: PlanWorkflowRequest,
): Promise<PlannedWorkflowOutput> {
  const idleTimeoutMs = request.timeoutMs ?? PLAN_IDLE_TIMEOUT_MS
  const totalTimeoutMs = Math.max(idleTimeoutMs, request.maxTimeoutMs ?? PLAN_TOTAL_TIMEOUT_MS)
  const totalSeconds = Math.max(1, Math.round(totalTimeoutMs / 1000))
  const deadline = Date.now() + totalTimeoutMs
  const ask = async (prompt: string): Promise<string> => {
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) {
      throw new LocalizedError({ key: 'light.timedOut', params: { seconds: totalSeconds } })
    }
    try {
      const messages = await askSmallModel(runtime, {
        dir: request.dir,
        model: request.model,
        prompt,
        name: 'the workflow plan',
        log: request.log,
        timeoutMs: Math.min(idleTimeoutMs, remainingMs),
        maxTimeoutMs: remainingMs,
        ...(request.signal ? { signal: request.signal } : {}),
        ...(request.providerLaunch ? { providerLaunch: request.providerLaunch } : {}),
      })
      const joined = messages.join('\n')
      return joined.includes('```') ? joined : (messages.findLast((m) => m.trim() !== '') ?? '')
    } catch (error) {
      if (error instanceof LocalizedError && error.key === 'light.timedOut') {
        throw new LocalizedError(
          { key: 'light.timedOut', params: { seconds: totalSeconds } },
          { cause: error },
        )
      }
      throw error
    }
  }

  const firstReply = await ask(planWorkflowPrompt(request))
  const first = parsePlannedWorkflow(firstReply)
  if (first.workflow && first.problems.length === 0) return first

  if (request.signal?.aborted) {
    throw new LocalizedError({ key: 'light.cancelled' })
  }
  if (deadline - Date.now() <= 0) return first

  const repairReply = await ask(repairWorkflowPrompt(request, first.yaml, first.problems))
  const repaired = parsePlannedWorkflow(repairReply)
  if (repaired.workflow && repaired.problems.length === 0) {
    return {
      ...repaired,
      summary: repaired.summary || first.summary,
    }
  }
  return repaired.yaml ? repaired : first
}
