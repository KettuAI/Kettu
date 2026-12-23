// A turn that used several models counts once, and once for each of them when one is chosen (#10132):
// as it is recorded, and for the turns recorded before version 10 of the database.

import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ModelTokens } from '../connection'
import { UsageDb, type DbSummaryFilter } from './db'
import { recordHidden, recordRows } from './record'

const DAY = 86_400_000
const day = Date.parse('2026-12-22T00:00:00Z')
const at = day + 12 * 3_600_000

const OPUS: ModelTokens = {
  model: 'claude-opus-5',
  tokens: { total: 1030, input: 3, output: 7, thought: null, cacheRead: 1000, cacheWrite: 20 },
}
const HAIKU: ModelTokens = {
  model: 'claude-haiku-5',
  tokens: { total: 55, input: 50, output: 5, thought: null, cacheRead: null, cacheWrite: null },
}
const hidden = (models: ModelTokens[]) =>
  recordHidden(
    'claude-code',
    { texts: [], tokens: null, model: null, models, durationMs: 0 },
    'x',
    at,
  )

let dir: string
let file: string
let db: UsageDb | null = null

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-model-turns-'))
  file = path.join(dir, 'usage.db')
})

afterEach(() => {
  db?.close()
  db = null
  rmSync(dir, { recursive: true, force: true })
})

const turn = (turnEntryId: string, models: ModelTokens[], project = '/work') =>
  recordRows({
    sessionId: 's',
    acpSessionId: 'acp',
    agentId: 'claude-code',
    project,
    turnEntryId,
    at,
    tokens: null,
    models,
    model: null,
  })

/** The turns of each part of a summary, and each model's own. */
function turns(filter?: DbSummaryFilter) {
  const clock = { from: day, to: day + DAY, zones: [{ from: day, offset: 0 }] }
  const summary = db!.summary(
    [day, day + DAY],
    day,
    day + DAY,
    { 'claude-code': 'kettu' },
    clock,
    filter,
  )
  const sum = (rows: readonly { turns: number }[]) => rows.reduce((all, row) => all + row.turns, 0)
  return {
    days: sum(summary.days),
    clock: sum(summary.clock),
    projects: sum(summary.projects),
    models: Object.fromEntries(summary.models.map((row) => [row.model, row.turns])),
  }
}

describe('the turns of a model', () => {
  for (const [name, models] of [
    ['first', [HAIKU, OPUS]],
    ['second', [OPUS, HAIKU]],
  ] as const) {
    it(`count a turn that reported it ${name}`, () => {
      db = UsageDb.open(file, () => {})
      db.write(turn('e:1', [...models]))
      for (const model of ['claude-haiku-5', 'claude-opus-5']) {
        const one = { days: 1, clock: 1, projects: 1, models: { [model]: 1 } }
        expect(turns({ model })).toEqual(one)
        expect(turns({ model, projects: ['/work'] })).toEqual(one)
      }
      const whole = {
        days: 1,
        clock: 1,
        projects: 1,
        models: { 'claude-haiku-5': 1, 'claude-opus-5': 1 },
      }
      expect(turns()).toEqual(whole)
      expect(turns({ projects: ['/work'] })).toEqual(whole)
      expect(db.totals(day, day + DAY, { 'claude-code': 'kettu' })[0]!.turns).toBe(1)
      // What a plugin adds up stays one turn.
      const { rows } = db.buckets({ from: 0, to: Number.MAX_SAFE_INTEGER, limit: 10 })
      expect(rows.reduce((sum, row) => sum + row.turns, 0)).toBe(1)
    })
  }

  it('leave out what Kettu asked for itself', () => {
    db = UsageDb.open(file, () => {})
    db.write(hidden([OPUS, HAIKU]))
    expect(turns({ model: 'claude-opus-5' }).days).toBe(0)
  })
})

describe('the upgrade to version 10', () => {
  /** Takes the file back to version 9, which kept no turns by model. */
  const downgrade = (change = '') => {
    db!.close()
    db = null
    const raw = new DatabaseSync(file)
    raw.exec(`
      ALTER TABLE usage DROP COLUMN model_turn;
      ALTER TABLE buckets DROP COLUMN model_turns;
      ${change}
      PRAGMA user_version = 9;`)
    raw.close()
    db = UsageDb.open(file, () => {})
  }

  it('fills in the turns already recorded and changes no other figure', () => {
    db = UsageDb.open(file, () => {})
    db.write([
      ...turn('e:1', [OPUS, HAIKU]),
      ...turn('e:10', [HAIKU, OPUS]),
      ...turn('e:2', [OPUS]),
      ...turn('e:3', [OPUS, HAIKU, { ...HAIKU, model: '' }], '/other'),
      ...hidden([OPUS, HAIKU]),
    ])
    const read = () => ({
      all: turns(),
      haiku: turns({ model: 'claude-haiku-5' }),
      unknown: turns({ model: '' }),
      buckets: db!.buckets({ from: 0, to: Number.MAX_SAFE_INTEGER, limit: 100 }),
    })
    const recorded = read()
    expect(recorded.all).toMatchObject({
      days: 4,
      models: { 'claude-opus-5': 4, 'claude-haiku-5': 3, '': 1 },
    })
    downgrade()
    expect(db!.status).toBe('ok')
    expect(read()).toEqual(recorded)
  })

  it('counts one model stored under two names once in a turn', () => {
    db = UsageDb.open(file, () => {})
    db.write(turn('e:1', [{ ...OPUS, model: 'gemini-helium' }, HAIKU]))
    downgrade(`
      UPDATE usage SET key = 'ob:s:e:1:gemini-4-helium', model = 'gemini-4-helium'
        WHERE model = 'claude-haiku-5';
      UPDATE buckets SET model = 'gemini-4-helium' WHERE model = 'claude-haiku-5';`)
    expect(turns({ model: 'gemini-helium' }).days).toBe(1)
  })

  it('keeps what does not tell its turn as it was', () => {
    db = UsageDb.open(file, () => {})
    db.write(turn('e:1', [OPUS, HAIKU]))
    // The rows are gone or name another model than their key; the sums are all there is.
    downgrade(`
      DELETE FROM usage WHERE model = 'claude-opus-5';
      UPDATE usage SET key = 'moved';`)
    expect(turns().days).toBe(1)
    expect(turns({ model: 'claude-opus-5' }).days).toBe(1)
    expect(turns({ model: 'claude-haiku-5' })).toMatchObject({
      days: 0,
      models: { 'claude-haiku-5': 0 },
    })
  })
})
