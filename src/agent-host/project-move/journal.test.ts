import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  Interrupted,
  recoverJournal,
  runJournal,
  StuckError,
  type JournalOp,
  type LastStep,
} from './journal'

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
  await runJournal(work, { id: 'one', ops: ops() }, { step: (name) => void steps.push(name) })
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

// Each step is flushed to the disk, so a busy one takes several times longer.
describe('runJournal', { timeout: 30_000 }, () => {
  it('replaces every file and leaves nothing behind', async () => {
    await runJournal(work, { id: 'one', ops: ops() })
    expect(await snapshot()).toEqual(NEW)
  })

  it('flushes every copy and every new file before the plan counts', async () => {
    const steps = await stepsOf()
    const flushed = steps.filter((name) => name.startsWith('flush ')).sort()
    // Copies of the three files that were there, and the three new ones.
    expect(flushed).toEqual(
      ['one.json', 'one.json', 'two.json', 'two.json', 'gone.md', 'gone.md']
        .map((name) => `flush ${name}`)
        .sort(),
    )
    expect(steps.lastIndexOf('commit')).toBeGreaterThan(
      steps.findLastIndex((name) => name.startsWith('flush ')),
    )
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
      const outcome = await runJournal(work, { id: 'one', ops: ops() }, { step }).then(
        () => 'done',
        () => 'failed',
      )
      // Once the change is marked made, a failed clean-up is left to the next start.
      if (steps[at]!.startsWith('clean'))
        expect((await recoverJournal(work)).outcome).toBe('finished')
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
      await expect(runJournal(work, { id: 'one', ops: ops() }, { step })).rejects.toBeInstanceOf(
        Interrupted,
      )
      const { outcome } = await recoverJournal(work)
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
        await runJournal(
          work,
          { id: 'one', ops: ops() },
          {
            step: () => {
              if (seen++ === middle) throw new Interrupted()
            },
          },
        ).catch(() => {})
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
        const { outcome } = await recoverJournal(work)
        const now = await snapshot()
        if (outcome === 'none') expect([NEW, old]).toContainEqual(now)
        else expect(now).toEqual(outcome === 'finished' ? NEW : old)
        if (!died) break
      }
    }
  })

  it('goes back whole when one file can never be replaced', async () => {
    const old = await snapshot()
    for (const op of ops()) {
      await reset()
      const name = path.basename(op.file)
      const step = (at: string): void => {
        if (/^(apply|restore) /.test(at) && at.endsWith(` ${name}`)) throw new Error('locked')
      }
      const failed = await runJournal(work, { id: 'one', ops: ops() }, { step }).catch(
        (error: unknown) => error,
      )
      expect(failed, name).not.toBeInstanceOf(StuckError)
      expect((failed as { file?: string }).file, name).toMatch(new RegExp(`${name}$`))
      expect(await snapshot(), name).toEqual(old)
    }
  })

  it.runIf(process.platform === 'darwin')('goes back whole past a file macOS locks', async () => {
    const old = await snapshot()
    const locked = path.join(root, 'data', 'two.json')
    const flags = (flag: string) => promisify(execFile)('/usr/bin/chflags', [flag, locked])
    await flags('uchg')
    try {
      await expect(runJournal(work, { id: 'one', ops: ops() })).rejects.toMatchObject({
        file: locked,
      })
      expect(await snapshot()).toEqual(old)
    } finally {
      await flags('nouchg')
    }
  })

  it('names the file that cannot go back, and puts it back once it can', async () => {
    const old = await snapshot()
    const first = path.join(root, 'data', 'one.json')
    let locked = true
    const step = (at: string): void => {
      if (at === 'apply write two.json') throw new Error('locked')
      if (locked && at === 'restore one.json') throw new Error('in use')
    }
    const stuck = await runJournal(work, { id: 'one', ops: ops() }, { step }).catch(
      (error: unknown) => error,
    )
    expect(stuck).toBeInstanceOf(StuckError)
    expect(stuck).toMatchObject({ file: first })
    await expect(recoverJournal(work, { step })).rejects.toMatchObject({ file: first })
    locked = false
    expect(await recoverJournal(work, { step })).toEqual({ outcome: 'reverted', id: 'one' })
    expect(await snapshot()).toEqual(old)
  })

  it('tells whose change it finished, and makes the next one over its leftovers', async () => {
    const step = (at: string): void => {
      if (at.startsWith('clean')) throw new Error('in use')
    }
    await runJournal(work, { id: 'one', ops: ops() }, { step })
    expect(await recoverJournal(work, { step })).toEqual({ outcome: 'finished', id: 'one' })
    const again: JournalOp[] = [
      {
        kind: 'write',
        file: path.join(root, 'data', 'one.json'),
        stage: (staged) => writeFile(staged, 'one newer\n'),
      },
    ]
    let seen = false
    await runJournal(
      work,
      { id: 'two', ops: again },
      {
        step: (at) => {
          if (at !== 'apply write one.json') return
          seen = true
          throw new Interrupted()
        },
      },
    ).catch(() => {})
    expect(seen).toBe(true)
    expect(await recoverJournal(work)).toEqual({ outcome: 'finished', id: 'two' })
    expect((await snapshot())[path.join('data', 'one.json')]).toBe(hex('one newer\n'))
  })

  it.each(['plan', 'undo'])('never takes a damaged %s for no change', async (marker) => {
    const step = (at: string): void => {
      if (at === 'apply write two.json') throw new (marker === 'plan' ? Interrupted : Error)('dies')
      if (at === 'restore one.json') throw new Interrupted()
    }
    await runJournal(work, { id: 'one', ops: ops() }, { step }).catch(() => {})
    const file = path.join(work, `${marker}.json`)
    const whole = await readFile(file)
    for (const text of ['', whole.toString().slice(0, 40), 'null', '{}']) {
      await writeFile(file, text)
      const before = await snapshot()
      await expect(recoverJournal(work)).rejects.toMatchObject({ file, state: 'damaged' })
      expect(await snapshot()).toEqual(before)
    }
    await writeFile(file, whole)
    expect((await recoverJournal(work)).id).toBe('one')
  })

  describe('with two steps for one file', () => {
    const write = (name: string, text: string): JournalOp => ({
      kind: 'write',
      file: path.join(root, 'data', name),
      stage: (staged) => writeFile(staged, text),
    })

    it('refuses before it touches anything', async () => {
      const old = await snapshot()
      const steps: string[] = []
      const step = (name: string) => void steps.push(name)
      const fresh = write('new/a.md', 'first')
      for (const second of [
        write('new/a.md', 'second'),
        { kind: 'remove', file: fresh.file } as const,
      ]) {
        const change = { id: 'one', ops: [...ops(), fresh, second] }
        await expect(runJournal(work, change, { step })).rejects.toMatchObject({ file: fresh.file })
      }
      expect(steps).toEqual([])
      expect(await snapshot()).toEqual(old)
      expect(await readdir(root)).toEqual(['data'])
    })

    it('loses neither when their names differ only in case', async () => {
      const old = await snapshot()
      await writeFile(path.join(root, 'CASE'), '')
      const oneName = await readFile(path.join(root, 'case')).then(
        () => true,
        () => false,
      )
      await rm(path.join(root, 'CASE'))
      const change = { id: 'one', ops: [write('new/a.md', 'first'), write('new/A.md', 'second')] }
      const done = await runJournal(work, change).then(
        () => true,
        () => false,
      )
      expect(done).toBe(!oneName)
      expect(await snapshot()).toEqual(
        oneName
          ? old
          : {
              ...old,
              [path.join('data', 'new', 'a.md')]: hex('first'),
              [path.join('data', 'new', 'A.md')]: hex('second'),
            },
      )
    })

    it('is not stopped by a staged file an earlier change left behind', async () => {
      await writeFile(path.join(root, 'data', 'one.json.kettu-move'), 'left')
      await runJournal(work, { id: 'one', ops: ops() })
      expect(await snapshot()).toEqual(NEW)
    })

    /** What a version that did not refuse them leaves when it dies after `applied` renames. */
    async function olderPlan(applied: number): Promise<void> {
      const file = path.join(root, 'data', 'new', 'a.md')
      const sources = ['x.md', 'y.md'].map((name) => path.join(root, 'data', 'sub', name))
      const planned = [
        { kind: 'write', file, staged: `${file}.kettu-move`, backup: null },
        { kind: 'remove', file: sources[0]!, staged: null, backup: path.join('old', '1') },
        { kind: 'write', file, staged: `${file}.kettu-move`, backup: null },
        { kind: 'remove', file: sources[1]!, staged: null, backup: path.join('old', '3') },
      ]
      await mkdir(path.join(work, 'old'), { recursive: true })
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(applied > 0 ? file : `${file}.kettu-move`, 'y')
      for (const [index, source] of sources.entries()) {
        await writeFile(path.join(work, 'old', String(index * 2 + 1)), path.basename(source, '.md'))
        if (applied <= index * 2 + 1) await writeFile(source, path.basename(source, '.md'))
      }
      const plan = { version: 1, id: 'older', ops: planned, data: 'kept' }
      await writeFile(path.join(work, 'plan.json'), JSON.stringify(plan))
    }

    it.each([0, 1, 2, 3, 4])('takes back what an older version left after %i', async (applied) => {
      const old = await snapshot()
      await olderPlan(applied)
      const last: LastStep = { run: async () => {}, begun: async () => false }
      expect(await recoverJournal(work, { last })).toEqual({ outcome: 'reverted', id: 'older' })
      expect(await snapshot()).toEqual({
        ...old,
        [path.join('data', 'sub', 'x.md')]: hex('x'),
        [path.join('data', 'sub', 'y.md')]: hex('y'),
      })
    })

    it('only goes on with an older one whose last part was begun', async () => {
      await olderPlan(4)
      const last: LastStep = { run: async () => {}, begun: async () => true }
      expect(await recoverJournal(work, { last })).toEqual({ outcome: 'finished', id: 'older' })
    })
  })

  describe('with a part made in place', () => {
    /** Two parts, the first of which cannot be taken back. */
    function last(fail: () => boolean) {
      const made: string[] = []
      const step: LastStep = {
        run: async ({ id, data }) => {
          if (!made.includes('a')) {
            if (fail()) throw new Error('disk full')
            made.push('a')
          }
          if (fail()) throw new StuckError('b', new Error('in use'), 'forward')
          made.push(`b ${id} ${String(data)}`)
        },
        begun: async () => made.length > 0,
      }
      return { made, step }
    }
    const change = () => ({ id: 'one', ops: ops(), data: 'kept' })

    it('puts the files back when none of it was made', async () => {
      const old = await snapshot()
      const { made, step } = last(() => true)
      await expect(runJournal(work, change(), { last: step })).rejects.toThrow('disk full')
      expect(made).toEqual([])
      expect(await snapshot()).toEqual(old)
    })

    it('only goes forward once a part was made, whatever fails then', async () => {
      let calls = 0
      const { made, step } = last(() => calls++ > 0)
      const stuck = { file: 'b', state: 'forward' }
      await expect(runJournal(work, change(), { last: step })).rejects.toMatchObject(stuck)
      await expect(recoverJournal(work, { last: step })).rejects.toMatchObject(stuck)
      const broken = (at: string): void => {
        if (at === 'apply sync') throw new Error('disk error')
      }
      await expect(recoverJournal(work, { last: step, step: broken })).rejects.toMatchObject({
        state: 'forward',
      })
      calls = -9
      expect(await recoverJournal(work, { last: step })).toEqual({ outcome: 'finished', id: 'one' })
      expect(made).toEqual(['a', 'b one kept'])
      expect(await snapshot()).toEqual(NEW)
    })
  })
})
