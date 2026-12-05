// What a work session's delivery report becomes: the steps its role file asks for, the waiting
// card when the role file says nothing, the user's choices on the card, and the cleanup Kettu adds.

import { describe, expect, it } from 'vitest'
import { botDeliveryMerged, botDeliveryWaits, parseBotDelivery } from '@shared/bot-delivery'
import {
  deliveryAfterAction,
  deliveryCleaned,
  deliveryFromReport,
  deliveryNextText,
  parseDeliveryReport,
  type BotDeliveryReport,
} from './delivery'

const change = { base: 'dev', added: 86, removed: 14, files: 4 }

function report(o: Record<string, unknown>): BotDeliveryReport {
  const parsed = parseDeliveryReport(o)
  if (typeof parsed === 'string') throw new Error(parsed)
  return parsed
}

describe('a delivery report', () => {
  it('needs a summary and well-formed checks and steps', () => {
    expect(parseDeliveryReport({})).toMatch(/summary/)
    expect(parseDeliveryReport({ summary: 'x', checks: [{ name: 'Tests' }] })).toMatch(/ok/)
    expect(
      parseDeliveryReport({ summary: 'x', steps: [{ kind: 'deploy', state: 'done' }] }),
    ).toMatch(/kind/)
    expect(parseDeliveryReport({ summary: 'x', checks_seconds: -1 })).toMatch(/seconds/)
  })

  it('leaves the worktree cleanup to Kettu', () => {
    expect(
      parseDeliveryReport({ summary: 'x', steps: [{ kind: 'cleanup', state: 'done' }] }),
    ).toMatch(/Kettu/)
  })

  it('orders the steps as a change goes through them and keeps the checks', () => {
    const parsed = report({
      summary: 'Retry after the session expires',
      checks: [
        { name: 'Type check', ok: true },
        { name: 'Tests', ok: true, count: 128 },
      ],
      checks_seconds: 252,
      rule: 'Open a PR, merge into dev once CI is green',
      steps: [
        { kind: 'merge', state: 'todo', into: 'dev' },
        { kind: 'push', state: 'done' },
        { kind: 'pr', state: 'done', pr: 4031 },
      ],
    })
    expect(parsed.steps.map((step) => step.kind)).toEqual(['push', 'pr', 'merge'])
    expect(parsed.checksMs).toBe(252_000)
    expect(parsed.checks[1]).toEqual({ name: 'Tests', ok: true, count: 128 })
  })
})

describe('the delivery a report makes', () => {
  it('follows the role file and adds the cleanup after a merge', () => {
    const delivery = deliveryFromReport(
      undefined,
      report({
        summary: 'Retry after the session expires',
        rule: 'Open a PR, merge into dev once CI is green',
        steps: [
          { kind: 'push', state: 'done' },
          { kind: 'pr', state: 'done', pr: 4031 },
          { kind: 'ci', state: 'running', passed: 3, total: 5 },
          { kind: 'merge', state: 'todo' },
        ],
      }),
      change,
      1_000,
    )
    expect(delivery.steps.map((step) => [step.kind, step.state])).toEqual([
      ['push', 'done'],
      ['pr', 'done'],
      ['ci', 'running'],
      ['merge', 'todo'],
      ['cleanup', 'todo'],
    ])
    expect(delivery).toMatchObject({ base: 'dev', added: 86, removed: 14, files: 4 })
    expect(botDeliveryWaits(delivery)).toBe(false)
    expect(parseBotDelivery(JSON.parse(JSON.stringify(delivery)))).toEqual(delivery)
  })

  it('keeps steps reported before when a later report moves only one', () => {
    const first = deliveryFromReport(
      undefined,
      report({
        summary: 's',
        rule: 'Open a PR',
        steps: [
          { kind: 'push', state: 'done' },
          { kind: 'pr', state: 'running' },
        ],
      }),
      change,
      1,
    )
    const next = deliveryFromReport(
      first,
      report({ summary: 's', rule: 'Open a PR', steps: [{ kind: 'pr', state: 'done', pr: 7 }] }),
      null,
      2,
    )
    expect(next.steps).toEqual([
      { kind: 'push', state: 'done' },
      { kind: 'pr', state: 'done', pr: 7 },
    ])
    expect(next.added).toBe(86)
  })

  it('waits for the user when the role file says nothing about the project', () => {
    const delivery = deliveryFromReport(
      undefined,
      report({ summary: 'Login page retries too', rule: null, steps: [] }),
      change,
      1,
    )
    expect(delivery.steps).toEqual([])
    expect(botDeliveryWaits(delivery)).toBe(true)
    expect(deliveryNextText(delivery)).toMatch(/do not push/)
  })
})

describe('the user acting on a delivery card', () => {
  const waiting = deliveryFromReport(undefined, report({ summary: 's', rule: null }), change, 1)

  it('gives a change without a rule the steps of the user’s choice', () => {
    const pr = deliveryAfterAction(waiting, 'push_pr')
    expect(pr.choice).toBe('push_pr')
    expect(pr.steps.map((step) => step.kind)).toEqual(['push', 'pr'])
    expect(botDeliveryWaits(pr)).toBe(false)

    const merge = deliveryAfterAction(waiting, 'merge')
    expect(merge.steps.map((step) => step.kind)).toEqual(['push', 'merge', 'cleanup'])
    expect(merge.steps[1]).toMatchObject({ into: 'dev' })
  })

  it('keeps the user’s choice through the session’s later reports', () => {
    const merge = deliveryAfterAction(waiting, 'merge')
    const after = deliveryFromReport(
      merge,
      report({ summary: 's', rule: null, steps: [{ kind: 'push', state: 'done' }] }),
      null,
      5,
    )
    expect(after.choice).toBe('merge')
    expect(after.steps.map((step) => [step.kind, step.state])).toEqual([
      ['push', 'done'],
      ['merge', 'todo'],
      ['cleanup', 'todo'],
    ])
  })

  it('holds the merge and lets it go on again', () => {
    const ruled = deliveryFromReport(
      undefined,
      report({ summary: 's', rule: 'Merge into dev', steps: [{ kind: 'merge', state: 'todo' }] }),
      change,
      1,
    )
    const held = deliveryAfterAction(ruled, 'hold')
    expect(held.held).toBe(true)
    expect(deliveryNextText(held)).toMatch(/do not merge/)
    const kept = deliveryFromReport(held, report({ summary: 's', rule: 'Merge into dev' }), null, 2)
    expect(kept.held).toBe(true)
    expect(deliveryAfterAction(held, 'continue').held).toBeUndefined()
  })

  it('marks a discarded change with no steps left', () => {
    const discarded = deliveryAfterAction(waiting, 'discard')
    expect(discarded.choice).toBe('discard')
    expect(botDeliveryWaits(discarded)).toBe(false)
  })
})

describe('cleaning up after a delivery', () => {
  it('marks the merge and the cleanup done once Kettu removed a merged worktree', () => {
    const delivery = deliveryFromReport(
      undefined,
      report({
        summary: 's',
        rule: 'Merge into dev',
        steps: [{ kind: 'merge', state: 'running' }],
      }),
      change,
      1,
    )
    const cleaned = deliveryCleaned(delivery, 9, true)
    expect(cleaned.cleanedAt).toBe(9)
    expect(botDeliveryMerged(cleaned)).toBe(true)
    expect(cleaned.steps.at(-1)).toEqual({ kind: 'cleanup', state: 'done' })
  })

  it('does not call a worktree that was already gone merged', () => {
    const delivery = deliveryFromReport(
      undefined,
      report({ summary: 's', rule: 'Merge into dev', steps: [{ kind: 'merge', state: 'todo' }] }),
      change,
      1,
    )
    expect(botDeliveryMerged(deliveryCleaned(delivery, 9, false))).toBe(false)
  })
})

describe('stored deliveries', () => {
  it('drops what does not read as one and keeps one step of each kind', () => {
    expect(parseBotDelivery({ summary: 'x' })).toBeNull()
    expect(parseBotDelivery(null)).toBeNull()
    const read = parseBotDelivery({
      summary: 'x',
      reportedAt: 1,
      checks: [{ name: 'Build', ok: true }, { bogus: 1 }],
      steps: [
        { kind: 'pr', state: 'done', pr: 3 },
        { kind: 'push', state: 'done' },
        { kind: 'pr', state: 'nope' },
      ],
      rule: '',
      choice: 'later',
    })
    expect(read).toMatchObject({
      checks: [{ name: 'Build', ok: true }],
      steps: [
        { kind: 'push', state: 'done' },
        { kind: 'pr', state: 'done', pr: 3 },
      ],
      rule: null,
    })
    expect(read?.choice).toBeUndefined()
  })
})
