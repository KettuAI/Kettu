import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Interrupted, recoverJournal, runJournal, type JournalOp } from './journal'

let root: string
let work: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-journal-'))
  work = path.join(root, 'work')
  await mkdir(path.join(root, 'data', 'sub'), { recursive: true })
  await writeFile(path.join(root, 'data', 'one.json'), 'one old\n')
  await writeFile(path.join(root, 'data', 'two.json'), Buffer.from([0, 255, 1, 2]))
  await writeFile(path.join(root, 'data', 'sub', 'gone.md'), 'moves away')
})

afterEach(() => rm(root, { recursive: true, force: true }))

function ops(): JournalOp[] {
  const text = (value: string) => async (staged: string) => writeFile(staged, value)
  return [
    { kind: 'write', file: path.join(root, 'data', 'one.json'), stage: text('one new\n') },
    { kind: 'write', file: path.join(root, 'data', 'two.json'), stage: text('two new\n') },
    { kind: 'write', file: path.join(root, 'data', 'fresh', 'gone.md'), stage: text('moves away') },
    { kind: 'remove', file: path.join(root, 'data', 'sub', 'gone.md') },
  ]
}

async function snapshot(folder = root): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const entry of await readdir(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    out[path.relative(root, file)] = (await readFile(file)).toString('hex')
  }
  return out
}

const hex = (text: string) => Buffer.from(text).toString('hex')
const NEW = {
  [path.join('data', 'one.json')]: hex('one new\n'),
  [path.join('data', 'two.json')]: hex('two new\n'),
  [path.join('data', 'fresh', 'gone.md')]: hex('moves away'),
}

async function stepsOf(): Promise<string[]> {
  const steps: string[] = []
  await runJournal(work, ops(), { step: (name) => void steps.push(name) })
  return steps
}

/** Puts the old state back for the next injected failure. */
async function reset(): Promise<void> {
  await rm(path.join(root, 'data'), { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
  await mkdir(path.join(root, 'data', 'sub'), { recursive: true })
  await writeFile(path.join(root, 'data', 'one.json'), 'one old\n')
  await writeFile(path.join(root, 'data', 'two.json'), Buffer.from([0, 255, 1, 2]))
  await writeFile(path.join(root, 'data', 'sub', 'gone.md'), 'moves away')
}

describe('runJournal', () => {
  it('replaces every file and leaves nothing behind', async () => {
    await runJournal(work, ops())
    expect(await snapshot()).toEqual(NEW)
  })

  it('puts every byte back when any step fails', async () => {
    const old = await snapshot()
    const steps = await stepsOf()
    expect(steps.length).toBeGreaterThan(12)
    for (let at = 0; at < steps.length; at++) {
      await reset()
      let seen = 0
      let failed = false
      const step = (): void => {
        if (failed || seen++ !== at) return
        failed = true
        throw new Error('disk full')
      }
      const outcome = await runJournal(work, ops(), { step }).then(
        () => 'done',
        () => 'failed',
      )
      // Once the change is marked made, a failed clean-up is left to the next start.
      if (steps[at]!.startsWith('clean')) expect(await recoverJournal(work)).toBe('finished')
      const after = await snapshot()
      expect(after, `step ${at} ${steps[at]}`).toEqual(outcome === 'done' ? NEW : old)
      if (!steps[at]!.startsWith('clean')) expect(outcome, steps[at]).toBe('failed')
    }
  })

  it('finishes or goes back whole after the process died at any step', async () => {
    const old = await snapshot()
    const steps = await stepsOf()
    const outcomes = new Set<string>()
    for (let at = 0; at < steps.length; at++) {
      await reset()
      let seen = 0
      const step = (): void => {
        if (seen++ === at) throw new Interrupted()
      }
      await expect(runJournal(work, ops(), { step })).rejects.toBeInstanceOf(Interrupted)
      const outcome = await recoverJournal(work)
      outcomes.add(outcome)
      expect(await snapshot(), `step ${at} ${steps[at]}`).toEqual(
        outcome === 'finished' ? NEW : old,
      )
    }
    expect(outcomes).toEqual(new Set(['none', 'finished']))
  })

  it('survives dying again while it recovers, going on or going back', async () => {
    const old = await snapshot()
    const steps = await stepsOf()
    const middle = steps.findIndex((name) => name.startsWith('apply')) + 2
    for (const broken of [false, true]) {
      for (let again = 0; again < 40; again++) {
        await reset()
        let seen = 0
        await runJournal(work, ops(), {
          step: () => {
            if (seen++ === middle) throw new Interrupted()
          },
        }).catch(() => {})
        let count = 0
        let failed = !broken
        const died = await recoverJournal(work, {
          step: (name) => {
            if (!failed && name.startsWith('apply')) {
              failed = true
              throw new Error('cannot write')
            }
            if (count++ === again) throw new Interrupted()
          },
        }).then(
          () => false,
          () => true,
        )
        const outcome = await recoverJournal(work)
        const now = await snapshot()
        if (outcome === 'none') expect([NEW, old]).toContainEqual(now)
        else expect(now).toEqual(outcome === 'finished' ? NEW : old)
        if (!died) break
      }
    }
  })
})
