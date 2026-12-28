// Synthesizes final handoff status and summary text from linked work requests and child handoffs.

import type { BotRequest } from '@shared/bots'
import { cleanText } from './chat-text'
import type { BotChildHandoffOutcome } from './storage'

export interface HandoffOutcome {
  status: 'completed' | 'failed'
  summary: string
}

export function formatChildHandoffOutcome(
  children: BotChildHandoffOutcome[],
  allFailed: boolean,
): HandoffOutcome {
  const status: 'completed' | 'failed' = allFailed ? 'failed' : 'completed'
  if (children.length === 1) {
    const child = children[0]!
    return {
      status,
      summary:
        cleanText(child.summary) ??
        (child.status === 'completed'
          ? `Completed "${child.title}".`
          : `Delegated handoff "${child.title}" failed.`),
    }
  }
  const lines = children.map((child) =>
    child.status === 'completed'
      ? `- ${child.title}: ${cleanText(child.summary) ?? 'Completed.'}`
      : `- ${child.title} (failed): ${cleanText(child.summary) ?? 'Failed.'}`,
  )
  return { status, summary: lines.join('\n') }
}

export function buildHandoffOutcome(
  linked: BotRequest[],
  childHandoffs: BotChildHandoffOutcome[],
  errorOf: (request: BotRequest) => string | null,
): HandoffOutcome {
  if (linked.length === 0 && childHandoffs.length === 0) {
    return {
      status: 'failed',
      summary: 'Dispatched work records are no longer available.',
    }
  }
  const deliveredCount =
    linked.filter((r) => r.status === 'delivered').length +
    childHandoffs.filter((child) => child.status === 'completed').length
  const status: 'completed' | 'failed' = deliveredCount > 0 ? 'completed' : 'failed'

  if (linked.length === 1 && childHandoffs.length === 0) {
    const req = linked[0]!
    if (req.status === 'delivered') {
      return {
        status,
        summary: cleanText(req.summary) ?? `Completed "${req.title}".`,
      }
    }
    if (req.status === 'cancelled') {
      return { status, summary: `Task "${req.title}" was cancelled.` }
    }
    if (req.status === 'expired') {
      return { status, summary: `Task "${req.title}" expired.` }
    }
    return {
      status,
      summary: cleanText(errorOf(req)) ?? cleanText(req.summary) ?? `Task "${req.title}" failed.`,
    }
  }

  if (linked.length === 0 && childHandoffs.length === 1) {
    const child = childHandoffs[0]!
    if (child.status === 'completed') {
      return {
        status,
        summary: cleanText(child.summary) ?? `Completed "${child.title}".`,
      }
    }
    return {
      status,
      summary: cleanText(child.summary) ?? `Delegated handoff "${child.title}" failed.`,
    }
  }

  const lines = [
    ...linked.map((req) => {
      if (req.status === 'delivered') {
        return `- ${req.title}: ${cleanText(req.summary) ?? 'Completed.'}`
      }
      if (req.status === 'cancelled') {
        return `- ${req.title} (cancelled)`
      }
      if (req.status === 'expired') {
        return `- ${req.title} (expired)`
      }
      return `- ${req.title} (failed): ${cleanText(errorOf(req)) ?? cleanText(req.summary) ?? 'Failed.'}`
    }),
    ...childHandoffs.map((child) => {
      if (child.status === 'completed') {
        return `- ${child.title}: ${cleanText(child.summary) ?? 'Completed.'}`
      }
      return `- ${child.title} (failed): ${cleanText(child.summary) ?? 'Failed.'}`
    }),
  ]
  return { status, summary: lines.join('\n') }
}
