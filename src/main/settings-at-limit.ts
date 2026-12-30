// Schema validation, lenient disk reading, patching, and agent-removal helpers for `atLimit`.

import { isAgentId, type AgentId } from '@shared/agents'
import {
  isAtLimitMode,
  MAX_AT_LIMIT_EFFORT_CHARS,
  MAX_AT_LIMIT_MODEL_CHARS,
  MAX_AT_LIMIT_STEPS,
  type AtLimitRule,
  type AtLimitSettings,
  type AtLimitStep,
} from '@shared/at-limit'

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function checkBoundedString(value: unknown, path: string, maxChars: number): string | null {
  if (typeof value !== 'string') return `"${path}" must be a string`
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxChars || CONTROL_CHAR_RE.test(trimmed)) {
    return `"${path}" must be a trimmed string of 1 to ${maxChars} characters without control characters`
  }
  return null
}

function normalizeStep(step: AtLimitStep): AtLimitStep {
  const model = step.model?.trim()
  const effort = step.effort?.trim()
  return {
    agent: step.agent,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  }
}

export function normalizeAtLimitRule(rule: AtLimitRule): AtLimitRule {
  return {
    mode: rule.mode,
    to: rule.to.map(normalizeStep),
    ...(rule.autoNext ? { autoNext: true } : {}),
    ...(rule.onFailure ? { onFailure: true } : {}),
  }
}

/** Validates an untrusted `atLimit` patch object: known modes, bounded list/strings, no self or duplicate steps. */
export function checkAtLimit(value: unknown, path: string): string | null {
  if (!isRecord(value)) return `"${path}" must be an object`
  for (const [id, rule] of Object.entries(value)) {
    if (!isAgentId(id)) return `"${path}.${id}" is not an agent id`
    if (rule === null) continue
    if (!isRecord(rule)) return `"${path}.${id}" must be an object or null`

    for (const key of Object.keys(rule)) {
      if (key !== 'mode' && key !== 'to' && key !== 'autoNext' && key !== 'onFailure') {
        return `Unknown setting "${path}.${id}.${key}"`
      }
    }

    if (!isAtLimitMode(rule.mode)) {
      return `"${path}.${id}.mode" must be "wait", "swap" or "stop"`
    }
    if (rule.autoNext !== undefined && typeof rule.autoNext !== 'boolean') {
      return `"${path}.${id}.autoNext" must be a boolean`
    }
    if (rule.onFailure !== undefined && typeof rule.onFailure !== 'boolean') {
      return `"${path}.${id}.onFailure" must be a boolean`
    }
    if (!Array.isArray(rule.to)) {
      return `"${path}.${id}.to" must be an array`
    }
    if (rule.to.length > MAX_AT_LIMIT_STEPS) {
      return `"${path}.${id}.to" may hold at most ${MAX_AT_LIMIT_STEPS} steps`
    }

    const seen = new Set<string>()
    for (const [index, step] of rule.to.entries()) {
      const stepPath = `${path}.${id}.to[${index}]`
      if (!isRecord(step)) return `"${stepPath}" must be an object`
      for (const key of Object.keys(step)) {
        if (key !== 'agent' && key !== 'model' && key !== 'effort') {
          return `Unknown setting "${stepPath}.${key}"`
        }
      }
      if (!isAgentId(step.agent)) {
        return `"${stepPath}.agent" is not an agent id`
      }
      if (step.agent === id) {
        return `"${stepPath}.agent" cannot name itself`
      }
      if (seen.has(step.agent)) {
        return `"${path}.${id}.to" names agent "${step.agent}" twice`
      }
      seen.add(step.agent)

      if (step.model !== undefined) {
        const problem = checkBoundedString(
          step.model,
          `${stepPath}.model`,
          MAX_AT_LIMIT_MODEL_CHARS,
        )
        if (problem) return problem
      }
      if (step.effort !== undefined) {
        const problem = checkBoundedString(
          step.effort,
          `${stepPath}.effort`,
          MAX_AT_LIMIT_EFFORT_CHARS,
        )
        if (problem) return problem
      }
    }
  }
  return null
}

/** Reads stored `atLimit` rules leniently from disk, recording problems and dropping bad entries. */
export function readAtLimit(raw: unknown, problems: string[]): AtLimitSettings {
  if (!isRecord(raw)) {
    problems.push('"atLimit" must be an object')
    return {}
  }
  const rules: AtLimitSettings = {}
  for (const [id, rawRule] of Object.entries(raw)) {
    if (!isAgentId(id)) {
      problems.push(`"atLimit.${id}" is not an agent id`)
      continue
    }
    if (!isRecord(rawRule)) {
      problems.push(`"atLimit.${id}" must be an object`)
      continue
    }
    if (!isAtLimitMode(rawRule.mode)) {
      problems.push(`"atLimit.${id}.mode" must be "wait", "swap" or "stop"`)
      continue
    }
    const cleanSteps: AtLimitStep[] = []
    if (!Array.isArray(rawRule.to)) {
      problems.push(`"atLimit.${id}.to" must be an array`)
    } else {
      const seen = new Set<string>([id])
      for (const [index, rawStep] of rawRule.to.entries()) {
        if (cleanSteps.length >= MAX_AT_LIMIT_STEPS) {
          problems.push(`"atLimit.${id}.to" may hold at most ${MAX_AT_LIMIT_STEPS} steps`)
          break
        }
        if (!isRecord(rawStep) || !isAgentId(rawStep.agent)) {
          problems.push(`"atLimit.${id}.to[${index}]" is not a valid step`)
          continue
        }
        if (seen.has(rawStep.agent)) {
          problems.push(`"atLimit.${id}.to[${index}].agent" is duplicate or names itself`)
          continue
        }
        let model: string | undefined
        if (rawStep.model !== undefined) {
          const problem = checkBoundedString(
            rawStep.model,
            `atLimit.${id}.to[${index}].model`,
            MAX_AT_LIMIT_MODEL_CHARS,
          )
          if (problem) problems.push(problem)
          else model = (rawStep.model as string).trim()
        }
        let effort: string | undefined
        if (rawStep.effort !== undefined) {
          const problem = checkBoundedString(
            rawStep.effort,
            `atLimit.${id}.to[${index}].effort`,
            MAX_AT_LIMIT_EFFORT_CHARS,
          )
          if (problem) problems.push(problem)
          else effort = (rawStep.effort as string).trim()
        }
        seen.add(rawStep.agent)
        cleanSteps.push({
          agent: rawStep.agent,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        })
      }
    }
    let autoNext = false
    if (rawRule.autoNext !== undefined) {
      if (typeof rawRule.autoNext === 'boolean') autoNext = rawRule.autoNext
      else problems.push(`"atLimit.${id}.autoNext" must be a boolean`)
    }
    let onFailure = false
    if (rawRule.onFailure !== undefined) {
      if (typeof rawRule.onFailure === 'boolean') onFailure = rawRule.onFailure
      else problems.push(`"atLimit.${id}.onFailure" must be a boolean`)
    }
    rules[id] = {
      mode: rawRule.mode,
      to: cleanSteps,
      ...(autoNext ? { autoNext: true } : {}),
      ...(onFailure ? { onFailure: true } : {}),
    }
  }
  return rules
}

/** Applies a per-agent `atLimit` patch into `target`, with `null` clearing an agent's own rule. */
export function applyAtLimitPatch(
  target: AtLimitSettings,
  patch: Partial<Record<AgentId, AtLimitRule | null>>,
): void {
  for (const [id, rule] of Object.entries(patch) as [AgentId, AtLimitRule | null][]) {
    if (rule === null) delete target[id]
    else if (rule !== undefined) target[id] = normalizeAtLimitRule(rule)
  }
}

/** Removes `agentId` from `atLimit` both as an owner and out of every other agent's steps. */
export function removeAgentFromAtLimit(atLimit: AtLimitSettings, agentId: AgentId): void {
  delete atLimit[agentId]
  for (const [id, rule] of Object.entries(atLimit) as [AgentId, AtLimitRule | undefined][]) {
    if (!rule) continue
    const nextTo = rule.to.filter((step) => step.agent !== agentId)
    if (nextTo.length === rule.to.length) continue
    atLimit[id] = {
      mode: rule.mode === 'swap' && nextTo.length === 0 && !rule.autoNext ? 'wait' : rule.mode,
      to: nextTo,
      ...(rule.autoNext ? { autoNext: true } : {}),
      ...(rule.onFailure ? { onFailure: true } : {}),
    }
  }
}
