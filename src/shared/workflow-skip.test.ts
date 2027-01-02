// Which steps the user can leave out of a workflow. The host, the app and the phones share this
// rule, so a client in another language takes over these cases as they are.

import { describe, expect, it } from 'vitest'
import { canSkipStep, type Workflow, type WorkflowStep } from './workflow'

/** Steps in order, each with where its outcomes lead: steps, `end:done` or `end:dropped`. */
type Steps = Record<string, { to: string[][]; by?: 'you' }>

interface Case {
  why: string
  steps: Steps
  /** What is left out already, the step asked about, and whether it can be left out too. */
  asks: [skipped: string[], step: string, can: boolean][]
}

const CASES: Case[] = [
  {
    why: 'steps in a row, until one is left',
    steps: { plan: { to: [['build']] }, build: { to: [['ship']] }, ship: { to: [['end:done']] } },
    asks: [
      [[], 'plan', true],
      [[], 'build', true],
      [[], 'ship', true],
      [['plan'], 'build', true],
      [['plan', 'build'], 'ship', false],
      [['ship', 'plan'], 'build', false],
      [['build'], 'build', true],
      [[], 'nowhere', false],
    ],
  },
  {
    why: 'an arrow back and one that gives the task up are no way forward',
    steps: {
      build: { to: [['check']] },
      check: { to: [['ship'], ['build'], ['check'], ['end:dropped']] },
      ship: { to: [['end:done'], ['build']] },
      never: { to: [['build'], ['end:dropped']] },
    },
    asks: [
      [[], 'check', true],
      [[], 'ship', true],
      [[], 'never', false],
    ],
  },
  {
    why: 'outcomes that lead to different places leave the choice to the user',
    steps: {
      triage: { to: [['fix'], ['ask']] },
      fix: { to: [['ship'], ['ship']] },
      ask: { to: [['ship'], ['end:done']] },
      plan: { to: [['ship'], ['ship', 'tell']] },
      ship: { to: [['end:done'], ['end:done']] },
      tell: { to: [['end:done']] },
    },
    asks: [
      [[], 'triage', false],
      [[], 'fix', true],
      [[], 'ask', false],
      [[], 'plan', false],
      [[], 'ship', true],
    ],
  },
  {
    why: 'a step that splits, the branches, and the one that brings them together',
    steps: {
      split: { to: [['front', 'back']] },
      front: { to: [['join']] },
      back: { to: [['join']] },
      join: { to: [['ship'], ['split']] },
      ship: { to: [['end:done']] },
    },
    asks: [
      [[], 'split', true],
      [['split'], 'front', true],
      [['split', 'front'], 'back', true],
      [['split', 'front', 'back'], 'join', true],
      [['split', 'front', 'back', 'join'], 'ship', false],
    ],
  },
  {
    why: 'a step that brings branches together and splits again has to merge them',
    steps: {
      split: { to: [['a', 'b']] },
      a: { to: [['join']] },
      b: { to: [['join']] },
      join: { to: [['c', 'd']] },
      c: { to: [['end:done']] },
      d: { to: [['end:done']] },
    },
    asks: [
      [[], 'join', false],
      [['a', 'b'], 'join', false],
      [[], 'a', true],
    ],
  },
  {
    why: 'so has one of two steps in a row that do so together, whichever is asked about last',
    steps: {
      split: { to: [['a', 'b']] },
      a: { to: [['join']] },
      b: { to: [['join']] },
      join: { to: [['tidy']] },
      tidy: { to: [['again']] },
      again: { to: [['c', 'd'], ['join']] },
      c: { to: [['end:done']] },
      d: { to: [['end:done']] },
    },
    asks: [
      [[], 'join', true],
      [[], 'again', true],
      [['join'], 'again', true],
      [['again'], 'join', true],
      [['join', 'tidy'], 'again', false],
      [['join', 'again'], 'tidy', false],
      [['tidy', 'again'], 'join', false],
    ],
  },
  {
    why: 'the user merges nothing, so a step of theirs in between does not help',
    steps: {
      split: { to: [['a', 'b']] },
      a: { to: [['join']] },
      b: { to: [['join']] },
      join: { to: [['again']], by: 'you' },
      again: { to: [['c', 'd']] },
      c: { to: [['end:done']] },
      d: { to: [['end:done']] },
    },
    asks: [
      [[], 'again', false],
      [[], 'join', true],
    ],
  },
]

function workflowOf(steps: Steps): Workflow {
  return {
    format: 1,
    name: 'Flow',
    description: '',
    locales: {},
    sendBackLimit: 3,
    steps: Object.entries(steps).map(([id, { to, by }]): WorkflowStep => ({
      id,
      name: id,
      prompt: id,
      by: by ?? 'agent',
      handIn: 'note',
      outcomes: to.map((ids, at) => {
        const end = ids[0] === 'end:done' ? 'done' : ids[0] === 'end:dropped' ? 'dropped' : null
        return { name: `Outcome ${at + 1}`, to: end ? [] : ids, end, limit: null }
      }),
      youReview: false,
      hint: null,
      reviewOf: [],
      tools: { mcp: [], skills: [] },
    })),
  }
}

describe('which steps can be left out', () => {
  for (const { why, steps, asks } of CASES) {
    it.each(asks)(`${why}: with %j skipped, %s -> %s`, (skipped, step, can) => {
      expect(canSkipStep(workflowOf(steps), step, skipped)).toBe(can)
    })
  }
})
