import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { t } from '../i18n'
import { canonicalPath } from '../paths'
import { DELETIONS_FILE, projectDirName } from '../memory/builtin-driver'
import { MemoryService } from '../memory/service'
import { Interrupted, StuckError } from './journal'
import {
  countMove,
  lastMove,
  missingSpace,
  movePending,
  moveRefusal,
  requestMove,
  resumeMove,
  storedMoves,
  stuckMessage,
  workFolder,
} from './move'

const CAN_TEST_CHMOD = process.platform !== 'win32' && process.getuid?.() !== 0

const platform = process.platform as Platform
let root: string
let data: string
let from: string
let to: string

const state = (name: string) => path.join(data, 'state', name)
const writeJson = async (file: string, value: unknown) => {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`)
}
const readJson = async (file: string) => JSON.parse(await readFile(file, 'utf8'))

/** An answer that begins with the project's folder, as agents write them. */
const said = () => `${from}/src/a.ts is done, see https://example.com//x`

beforeEach(async () => {
  root = await canonicalPath(await mkdtemp(path.join(os.tmpdir(), 'kettu-move-')))
  data = path.join(root, 'data')
  from = path.join(root, 'code', 'proj')
  to = path.join(root, 'moved', 'proj new')
  await mkdir(to, { recursive: true })
  await seed()
})

afterEach(() => rm(root, { recursive: true, force: true }))

/** Puts the data back as it was first made, byte for byte. */
async function again(): Promise<void> {
  await rm(data, { recursive: true, force: true })
  await cp(`${data}-first`, data, { recursive: true })
}

async function seed(): Promise<void> {
  await writeJson(state('projects.json'), {
    version: 9,
    pinnedProjectOrder: [from, `${from}-2`],
    projects: [
      {
        path: from,
        name: 'proj',
        folders: [path.join(root, 'elsewhere')],
        rememberedRepositories: [path.join(from, 'lib')],
        scripts: [{ id: 's', name: 'Build', command: 'make' }],
        order: 3,
      },
      { path: `${from}-2`, name: 'proj-2' },
      { path: path.join(from, 'packages', 'x'), name: 'x' },
    ],
  })
  await writeJson(state('sessions.json'), {
    version: 9,
    sessions: [
      { id: 'a', projectPath: from, role: { title: 'Dev', instructions: said() } },
      { id: 'b', projectPath: from, archivedAt: 5, parentId: 'a' },
      {
        id: 'c',
        projectPath: from,
        worktree: { path: path.join(root, 'code', 'wt'), repo: from, branch: 'x' },
      },
      { id: 'd', projectPath: `${from}-2` },
    ],
  })
  await writeJson(state('routines.json'), {
    version: 1,
    routines: [{ id: 'r', name: 'Nightly', projectPath: from, prompt: from }],
  })
  await writeJson(state('project-mcp.json'), {
    version: 3,
    folders: { [from]: { all: true, servers: { yes: true, no: false } } },
  })
  await writeJson(state('file-encodings.json'), {
    version: 1,
    projects: { [from]: { encoding: 'gb18030', at: 1, files: { 'a.txt': { at: 1 } } } },
  })
  await writeJson(state('dispatches.json'), { version: 1, items: [{ projectPath: from }] })
  await writeJson(state('a-later-store.json'), { version: 1, folder: path.join(from, 'z') })
  await writeJson(path.join(data, 'bots', 'bot-1', 'bot.json'), {
    id: 'bot-1',
    targets: [
      { hostId: null, projects: [{ path: from }] },
      { hostId: 'other', projects: [{ path: from }] },
    ],
  })
  const memory = path.join(data, 'memory', 'projects', projectDirName(from))
  await writeJson(path.join(memory, 'project.json'), { version: 1, path: from })
  await writeFile(path.join(memory, 'MEMORY.md'), '# Project memory: proj\n\n- [One](one.md)\n')
  await writeFile(path.join(memory, 'one.md'), 'the fact')

  const threads = new DatabaseSync(state('threads.db'))
  threads.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE threads (session_id TEXT PRIMARY KEY, session_json TEXT NOT NULL);
    CREATE TABLE entries (session_id TEXT, json TEXT);
    CREATE TABLE artifacts (id TEXT PRIMARY KEY, project TEXT NOT NULL);
    CREATE TABLE workflow_tasks (task_id TEXT PRIMARY KEY, project_path TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE autofix_watches (pr_url TEXT PRIMARY KEY, project_path TEXT NOT NULL);
    CREATE TABLE routine_runs (seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL, json TEXT NOT NULL);`)
  threads
    .prepare('INSERT INTO routine_runs VALUES (1, ?, ?)')
    .run('run', JSON.stringify({ output: said(), changedFiles: [from] }))
  threads
    .prepare('INSERT INTO threads VALUES (?, ?)')
    .run('a', JSON.stringify({ projectPath: from, title: from }))
  threads.prepare('INSERT INTO entries VALUES (?, ?)').run('a', JSON.stringify({ text: from }))
  threads.prepare('INSERT INTO artifacts VALUES (?, ?), (?, ?)').run('1', from, '2', `${from}-2`)
  threads
    .prepare('INSERT INTO workflow_tasks VALUES (?, ?, ?)')
    .run('t', from, JSON.stringify({ projectPath: from, rounds: [{ hostId: 'h', cwd: from }] }))
  threads.prepare('INSERT INTO autofix_watches VALUES (?, ?)').run('pr', from)
  threads.close()

  const usage = new DatabaseSync(state('usage.db'))
  usage.exec(`CREATE TABLE usage (key TEXT PRIMARY KEY, project TEXT) STRICT, WITHOUT ROWID;
    CREATE TABLE buckets (quarter INTEGER, source TEXT, agent_id TEXT, model TEXT, project TEXT,
      reported INTEGER, rows INTEGER NOT NULL, cost REAL NOT NULL,
      PRIMARY KEY (quarter, source, agent_id, model, project, reported)) STRICT, WITHOUT ROWID;`)
  usage.prepare('INSERT INTO usage VALUES (?, ?), (?, NULL)').run('1', from, '2')
  const bucket = usage.prepare("INSERT INTO buckets VALUES (1, 'kettu', 'c', 'm', ?, 0, ?, ?)")
  bucket.run(from, 2, 1.5)
  bucket.run(to, 3, 0.5)
  usage.close()

  const bots = new DatabaseSync(state('bots.db'))
  bots.exec('CREATE TABLE requests (id TEXT PRIMARY KEY, json TEXT NOT NULL)')
  bots.prepare('INSERT INTO requests VALUES (?, ?)').run('q', JSON.stringify({ projectPath: from }))
  bots.close()
  await cp(data, `${data}-first`, { recursive: true })
}

async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const entry of await readdir(data, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    const name = path.relative(data, file)
    if (name === path.join('state', 'project-move-result.json')) continue
    // Any reader of a database leaves these beside it, empty.
    if (/\.db-(wal|shm)$/.test(name) && !name.includes('kettu-move')) continue
    out[name] = (await readFile(file)).toString('base64')
  }
  return out
}

const request = () => requestMove(data, { id: 'move-1', from, to, at: 7 })
const rows = (file: string, sql: string) => {
  const db = new DatabaseSync(state(file), { readOnly: true })
  try {
    return db.prepare(sql).all()
  } finally {
    db.close()
  }
}

const botRequests = () =>
  rows('bots.db', 'SELECT json FROM requests').map(
    ({ json }) => JSON.parse(String(json)) as unknown,
  )

describe('resumeMove', () => {
  it('does nothing without a request', async () => {
    const before = await snapshot()
    expect(await resumeMove(data, { platform })).toBeNull()
    expect(await snapshot()).toEqual(before)
  })

  it('moves everything stored by the path, and nothing else', async () => {
    await request()
    expect(await resumeMove(data, { platform })).toMatchObject({ id: 'move-1', ok: true })

    const projects = await readJson(state('projects.json'))
    expect(projects.pinnedProjectOrder).toEqual([to, `${from}-2`])
    expect(projects.projects[0]).toMatchObject({
      path: to,
      name: 'proj new',
      folders: [path.join(root, 'elsewhere')],
      rememberedRepositories: [path.join(to, 'lib')],
      scripts: [{ command: 'make' }],
      order: 3,
    })
    expect(await storedMoves(data)).toEqual([{ id: 'move-1', from, to, at: 7 }])
    expect(projects.projects[1].path).toBe(`${from}-2`)
    expect(projects.projects[2].path).toBe(path.join(to, 'packages', 'x'))

    const { sessions } = await readJson(state('sessions.json'))
    expect(sessions.map((s: { projectPath: string }) => s.projectPath)).toEqual([
      to,
      to,
      to,
      `${from}-2`,
    ])
    expect(sessions[0].folderMoved).toBe(true)
    expect(sessions[3].folderMoved).toBeUndefined()
    expect(sessions[0].role.instructions).toBe(said())
    expect(sessions[2].worktree).toEqual({
      path: path.join(root, 'code', 'wt'),
      repo: to,
      branch: 'x',
    })
    expect((await readJson(state('routines.json'))).routines[0]).toMatchObject({
      projectPath: to,
      prompt: from,
    })
    // Refusals follow; what was allowed was allowed for the old folder's files.
    expect((await readJson(state('project-mcp.json'))).folders).toEqual({
      [to]: { servers: { no: false } },
    })
    expect((await readJson(state('file-encodings.json'))).projects).toEqual({
      [to]: { encoding: 'gb18030', at: 1, files: { 'a.txt': { at: 1 } } },
    })
    expect((await readJson(state('a-later-store.json'))).folder).toBe(path.join(to, 'z'))
    expect((await readJson(state('dispatches.json'))).items[0].projectPath).toBe(from)
    const bot = await readJson(path.join(data, 'bots', 'bot-1', 'bot.json'))
    expect(bot.targets[0].projects[0].path).toBe(to)
    expect(bot.targets[1].projects[0].path).toBe(from)

    const memory = path.join(data, 'memory', 'projects')
    expect(await readdir(memory)).toEqual([projectDirName(to)])
    expect(await readFile(path.join(memory, projectDirName(to), 'one.md'), 'utf8')).toBe('the fact')
    expect(await readJson(path.join(memory, projectDirName(to), 'project.json'))).toEqual({
      version: 1,
      path: to,
    })

    expect(rows('threads.db', 'SELECT id, project FROM artifacts ORDER BY id')).toEqual([
      { id: '1', project: to },
      { id: '2', project: `${from}-2` },
    ])
    expect(rows('threads.db', 'SELECT project_path FROM autofix_watches')).toEqual([
      { project_path: to },
    ])
    const [task] = rows('threads.db', 'SELECT project_path, json FROM workflow_tasks')
    expect(task!.project_path).toBe(to)
    expect(JSON.parse(String(task!.json))).toEqual({
      projectPath: to,
      rounds: [{ hostId: 'h', cwd: from }],
    })
    const [thread] = rows('threads.db', 'SELECT session_json FROM threads')
    expect(JSON.parse(String(thread!.session_json))).toEqual({ projectPath: to, title: from })
    const [run] = rows('threads.db', 'SELECT json FROM routine_runs')
    expect(JSON.parse(String(run!.json))).toEqual({
      output: said(),
      changedFiles: [from],
    })
    const [entry] = rows('threads.db', 'SELECT json FROM entries')
    expect(JSON.parse(String(entry!.json))).toEqual({ text: from })
    expect(rows('usage.db', 'SELECT project, rows, cost FROM buckets')).toEqual([
      { project: to, rows: 5, cost: 2 },
    ])
    expect(botRequests()).toEqual([{ projectPath: to }])
    expect(await readdir(workFolder(data)).catch(() => 'gone')).toBe('gone')
  })

  it('merges memory into a folder the new path already has', async () => {
    const target = path.join(data, 'memory', 'projects', projectDirName(to))
    await writeJson(path.join(target, 'project.json'), { version: 1, path: to })
    await writeFile(
      path.join(target, 'MEMORY.md'),
      '# Project memory: proj new\n\n- [Two](one.md)\n',
    )
    await writeFile(path.join(target, 'one.md'), 'another fact')
    await request()
    expect(await resumeMove(data, { platform })).toMatchObject({ ok: true })
    expect((await readdir(target)).sort()).toEqual([
      'MEMORY.md',
      'one-2.md',
      'one.md',
      'project.json',
    ])
    expect(await readFile(path.join(target, 'one.md'), 'utf8')).toBe('another fact')
    expect(await readFile(path.join(target, 'one-2.md'), 'utf8')).toBe('the fact')
    expect(await readFile(path.join(target, 'MEMORY.md'), 'utf8')).toContain('[One](one-2.md)')
  })

  describe('memory whose names or folders meet', () => {
    const projects = () => path.join(data, 'memory', 'projects')
    const target = () => path.join(projects(), projectDirName(to))
    const own = () => path.join(projects(), projectDirName(from))
    /** Fills a memory folder; the one named after the old path is there from the start. */
    const fill = async (dir: string, files: Record<string, string>) => {
      await mkdir(dir, { recursive: true })
      for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text)
    }
    /** A second folder of the same project, as an import or a copy leaves it. */
    const second = async (files: Record<string, string>) => {
      const dir = path.join(projects(), 'copy')
      await writeJson(path.join(dir, 'project.json'), { version: 1, path: from })
      await fill(dir, files)
    }
    const index = () => readFile(path.join(target(), 'MEMORY.md'), 'utf8')
    /** What each row of the index opens, by its title. */
    const opened = async (): Promise<Record<string, string>> => {
      const out: Record<string, string> = {}
      for (const [, title, name] of (await index()).matchAll(/^- \[(.*)\]\((.*)\)\r?$/gm)) {
        expect(await readdir(target())).toContain(name)
        out[title!] = await readFile(path.join(target(), name!), 'utf8')
      }
      return out
    }
    const change = async () => {
      await request()
      expect(await resumeMove(data, { platform })).toMatchObject({ ok: true })
      expect(await readdir(projects())).toEqual([projectDirName(to)])
    }
    const COPY = {
      'MEMORY.md': '# Project memory: proj\n\n- [Other one](one.md)\n- [Two](two.md)\n',
      'one.md': 'another fact',
      'two.md': 'the second',
    }

    it.each([false, true])('keeps all of two folders (one is there already: %s)', async (there) => {
      await second(COPY)
      if (there) await fill(target(), { 'MEMORY.md': '- [Mine](one.md)\n', 'one.md': 'mine' })
      await change()
      expect(await opened()).toEqual({
        One: 'the fact',
        'Other one': 'another fact',
        Two: 'the second',
        ...(there ? { Mine: 'mine' } : {}),
      })
      expect((await readdir(target())).length).toBe(there ? 6 : 5)
      expect(await readJson(path.join(target(), 'project.json'))).toEqual({ version: 1, path: to })
    })

    it('merges what was deleted in two folders, without what either still has', async () => {
      const gone = (at: number) => ({ at, content: 'x' })
      const list = (deleted: Record<string, unknown>) => JSON.stringify({ version: 1, deleted })
      await second({ ...COPY, [DELETIONS_FILE]: list({ a: gone(1), 'one-2': gone(2) }) })
      await fill(own(), { [DELETIONS_FILE]: list({ a: gone(5), two: gone(3) }) })
      await change()
      expect((await readJson(path.join(target(), DELETIONS_FILE))).deleted).toEqual({
        a: gone(5),
        'one-2': gone(2),
      })
      expect(Object.keys(await opened()).sort()).toEqual(['One', 'Other one', 'Two'])
      expect(await readdir(target())).toContain('one-3.md')
    })

    it('is all there or untouched wherever the process died, and then can be made', async () => {
      await second(COPY)
      await rm(`${data}-first`, { recursive: true })
      await cp(data, `${data}-first`, { recursive: true })
      const before = await snapshot()
      const steps: string[] = []
      await request()
      await resumeMove(data, { platform, step: (name) => void steps.push(name) })
      const all = await opened()
      expect(Object.keys(all)).toHaveLength(3)
      for (const [at, name] of steps.entries()) {
        if (!/ (one|one-2|two|MEMORY)\.md$|^commit$/.test(name)) continue
        await again()
        await request()
        let seen = 0
        const step = (): void => {
          if (seen++ === at) throw new Interrupted()
        }
        await expect(resumeMove(data, { platform, step })).rejects.toBeInstanceOf(Interrupted)
        const result = await resumeMove(data, { platform })
        if (!result!.ok) {
          expect(await snapshot(), `step ${at} ${name}`).toEqual(before)
          await requestMove(data, { id: 'move-2', from, to, at: 8 })
          expect(await resumeMove(data, { platform })).toMatchObject({ ok: true })
        }
        expect(await opened(), `step ${at} ${name}`).toEqual(all)
      }
    }, 120_000)

    it('writes the new names into an index the new folder did not have', async () => {
      await fill(target(), { 'one.md': 'mine' })
      const text = (heading: string, name: string) =>
        `# Project memory: ${heading}\r\n\r\nSee [it](one.md).\r\n\r\n- [One](${name})\r\n\r\nThe end`
      await fill(own(), { 'MEMORY.md': text('proj', 'one.md') })
      await change()
      expect(await index()).toBe(text('proj new', 'one-2.md'))
      expect(await opened()).toEqual({ One: 'the fact' })
    })

    it.each([false, true])('follows each link once (an index is there: %s)', async (there) => {
      const mine = { 'one.md': 'mine', 'one-2.md': 'mine too' }
      await fill(target(), { ...mine, ...(there ? { 'MEMORY.md': '- [Mine](one.md)\n' } : {}) })
      await fill(own(), {
        'MEMORY.md': '- [One](one.md)\n- [Next](one-2.md)\n- [Third](one-3.md)\n',
        'one-2.md': 'the next',
        'one-3.md': 'the third',
      })
      await change()
      expect(await opened()).toEqual({
        One: 'the fact',
        Next: 'the next',
        Third: 'the third',
        ...(there ? { Mine: 'mine' } : {}),
      })
      expect(await readFile(path.join(target(), 'one-3.md'), 'utf8')).toBe('the third')
    })

    it('takes names that differ only in case for one, in files and in links', async () => {
      await fill(target(), { 'ONE.md': 'mine' })
      await fill(own(), { 'MEMORY.md': '- [One](One.md)\n' })
      await second({ 'Two.md': 'upper', 'MEMORY.md': '- [Upper](Two.md)\n' })
      await fill(own(), { 'two.md': 'lower', 'MEMORY.md': '- [One](One.md)\n- [Lower](two.md)\n' })
      await change()
      expect(await opened()).toEqual({ One: 'the fact', Upper: 'upper', Lower: 'lower' })
      const names = (await readdir(target())).map((name) => name.toLowerCase())
      expect(new Set(names).size).toBe(names.length)
    })

    it('gives a long name a new one that is still a memory id', async () => {
      const long = 'a'.repeat(64)
      await fill(target(), { [`${long}.md`]: 'mine' })
      await fill(own(), { [`${long}.md`]: 'long', 'MEMORY.md': `- [Long](${long}.md)\n` })
      await change()
      expect(await opened()).toEqual({ Long: 'long' })
      expect(await readdir(target())).toContain(`${'a'.repeat(62)}-2.md`)
    })
  })

  describe('the list of deleted memories', () => {
    const folderOf = (project: string) =>
      path.join(data, 'memory', 'projects', projectDirName(project))
    const listOf = (project: string) => path.join(folderOf(project), DELETIONS_FILE)
    const gone = (at: number, content = 'x') => ({ at, content })
    const write = (project: string, deleted: Record<string, unknown>) =>
      writeJson(listOf(project), { version: 1, deleted })
    const memory = (project: string, id: string, text: string) =>
      writeFile(path.join(folderOf(project), `${id}.md`), text)
    const change = async () => {
      await request()
      expect(await resumeMove(data, { platform })).toMatchObject({ ok: true })
      expect(await readdir(path.join(data, 'memory', 'projects'))).toEqual([projectDirName(to)])
    }

    it('goes along as it is', async () => {
      await write(from, { old: gone(5) })
      const before = await readFile(listOf(from), 'utf8')
      await change()
      expect(await readFile(listOf(to), 'utf8')).toBe(before)
    })

    it('becomes one of both, without what either folder still has', async () => {
      await write(from, { a: gone(5, 'new'), b: gone(1, 'old'), kept: gone(9), mine: gone(2) })
      await write(to, { a: gone(1, 'old'), b: gone(5, 'new'), one: gone(9), theirs: gone(3) })
      await memory(to, 'kept', 'still here')
      await change()
      // `one` comes from the old folder and `kept` was in the new one.
      expect((await readJson(listOf(to))).deleted).toEqual({
        a: gone(5, 'new'),
        b: gone(5, 'new'),
        mine: gone(2),
        theirs: gone(3),
      })
      expect((await readdir(folderOf(to))).sort()).toEqual(
        ['MEMORY.md', DELETIONS_FILE, 'kept.md', 'one.md', 'project.json'].sort(),
      )
    })

    it.each(['from', 'to'])(
      'counts only for the other folder when only %s has one',
      async (has) => {
        await memory(from, 'two', 'the second')
        await mkdir(folderOf(to), { recursive: true })
        await memory(to, 'three', 'the third')
        const deleted = { two: gone(1), three: gone(1), four: gone(1) }
        await write(has === 'from' ? from : to, deleted)
        await change()
        expect((await readJson(listOf(to))).deleted).toEqual({ four: gone(1) })
      },
    )

    it('keeps its names from a memory that needs another one', async () => {
      await mkdir(folderOf(to), { recursive: true })
      await memory(to, 'one', 'another fact')
      await write(to, { 'one-2': gone(1) })
      await write(from, { 'one-3': gone(1) })
      await change()
      expect(await readFile(path.join(folderOf(to), 'one-4.md'), 'utf8')).toBe('the fact')
      expect(Object.keys((await readJson(listOf(to))).deleted).sort()).toEqual(['one-2', 'one-3'])
    })

    it.each(['from', 'to'])('never fails the change when the one in %s is damaged', async (bad) => {
      await write(from, { mine: gone(1) })
      await write(to, { theirs: gone(1) })
      await writeFile(listOf(bad === 'from' ? from : to), '{"version":1,"del')
      await change()
      const left = bad === 'from' ? 'theirs' : 'mine'
      expect((await readJson(listOf(to))).deleted).toEqual({ [left]: gone(1) })
    })

    it('says afterwards what was deleted in both, and nothing that is there', async () => {
      const service = (project: string) =>
        new MemoryService({
          root: path.join(data, 'memory'),
          log: () => {},
          projects: () => [{ path: project, name: 'proj' }],
          claudeAgents: () => [],
        })
      const by = { agentId: null, sessionId: null }
      const deletedIds: string[] = []
      for (const project of [from, to]) {
        const scope = { layer: 'project' as const, project }
        const memories = service(project)
        for (const title of ['Same', `Only ${path.basename(project)}`]) {
          await memories.save(scope, null, { title, description: '', body: project }, by)
        }
        await memories.save(scope, null, { title: 'Gone', description: '', body: project }, by)
        const entry = (await memories.list(scope)).find(({ title }) => title === 'Gone')!
        await memories.remove(scope, entry.id, by)
        deletedIds.push(entry.id)
      }
      await change()
      const scope = { layer: 'project' as const, project: to }
      const memories = service(to)
      expect((await memories.list(scope)).map(({ title }) => title).sort()).toEqual(
        ['Only proj', 'Only proj new', 'Same', 'Same', 'One'].sort(),
      )
      const deleted = (await memories.deletions(scope)).map(({ id }) => id)
      expect(deleted.sort()).toEqual([...new Set(deletedIds)].sort())
    })
  })

  /** Every step of the change in order; from `committed` on, a database has it for good. */
  async function stepsOf(): Promise<{ steps: string[]; committed: number }> {
    const steps: string[] = []
    await request()
    await resumeMove(data, { platform, step: (name) => void steps.push(name) })
    const committed = steps.indexOf('database commit usage.db')
    expect(committed).toBeGreaterThan(steps.indexOf('database commit threads.db'))
    return { steps, committed }
  }

  it('leaves every byte as it was when any step fails, and says so', async () => {
    const before = await snapshot()
    const { steps, committed } = await stepsOf()
    for (let at = 0; at < committed; at++) {
      await again()
      await request()
      let seen = 0
      let failed = false
      const result = await resumeMove(data, {
        platform,
        step: () => {
          if (failed || seen++ !== at) return
          failed = true
          throw new Error('bad sector')
        },
      })
      expect(result, steps[at]).toMatchObject({ ok: false })
      expect(result!.error, steps[at]).toContain('bad sector')
      expect(await snapshot(), `step ${at} ${steps[at]}`).toEqual(before)
    }
  }, 120_000)

  it('finishes the change when a step fails after one database has it', async () => {
    const { steps, committed } = await stepsOf()
    for (let at = committed; !steps[at]!.startsWith('clean'); at++) {
      await again()
      await request()
      let locked = true
      const step = (name: string): void => {
        if (locked && name === steps[at]) throw new Error('disk error')
      }
      for (let start = 0; start < 2; start++) {
        const stuck = await resumeMove(data, { platform, step }).catch((error: unknown) => error)
        expect(stuck, steps[at]).toBeInstanceOf(StuckError)
        expect(stuck, steps[at]).toMatchObject({ state: 'forward' })
        expect(stuckMessage(stuck as StuckError)).toContain((stuck as StuckError).file)
        expect((await readJson(state('projects.json'))).projects[0].path).toBe(to)
      }
      locked = false
      expect(await resumeMove(data, { platform, step })).toMatchObject({ id: 'move-1', ok: true })
      expect(rows('usage.db', 'SELECT project, rows FROM buckets')).toEqual([
        { project: to, rows: 5 },
      ])
      expect(botRequests()).toEqual([{ projectPath: to }])
      expect(await storedMoves(data)).toHaveLength(1)
    }
  })

  it('is all new or all old at the next start, wherever the process died', async () => {
    const before = await snapshot()
    const steps: string[] = []
    await request()
    await resumeMove(data, { platform, step: (name) => void steps.push(name) })
    const results = new Set<boolean>()
    for (let at = 0; at < steps.length; at++) {
      await again()
      await request()
      let seen = 0
      await expect(
        resumeMove(data, {
          platform,
          step: () => {
            if (seen++ === at) throw new Interrupted()
          },
        }),
      ).rejects.toBeInstanceOf(Interrupted)
      const result = await resumeMove(data, { platform })
      expect(result, steps[at]).not.toBeNull()
      results.add(result!.ok)
      const { projects } = await readJson(state('projects.json'))
      if (result!.ok) {
        expect(projects[0].path).toBe(to)
        expect(rows('usage.db', 'SELECT project, rows FROM buckets')).toEqual([
          { project: to, rows: 5 },
        ])
        expect(rows('threads.db', 'SELECT project_path FROM autofix_watches')).toEqual([
          { project_path: to },
        ])
        expect(botRequests()).toEqual([{ projectPath: to }])
      } else expect(await snapshot(), `step ${at} ${steps[at]}`).toEqual(before)
      expect(await resumeMove(data, { platform })).toBeNull()
    }
    expect(results).toEqual(new Set([true, false]))
  }, 120_000)

  it('leaves every byte as it was when one file can never be replaced, and names it', async () => {
    const before = await snapshot()
    for (const name of ['projects.json', 'sessions.json', 'threads.db', 'usage.db', 'bots.db']) {
      await again()
      await request()
      const result = await resumeMove(data, {
        platform,
        step: (at) => {
          if (/^(apply|restore|database) /.test(at) && at.endsWith(` ${name}`)) {
            if (at !== 'database commit usage.db') throw new Error('EPERM')
          }
        },
      })
      expect(result, name).toMatchObject({ ok: false })
      expect(result!.error, name).toContain(state(name))
      expect(await snapshot(), name).toEqual(before)
    }
  })

  it('says which file keeps the host from starting, and goes back once it can be written', async () => {
    const before = await snapshot()
    await request()
    let locked = true
    const step = (at: string): void => {
      if (at === 'database change threads.db') throw new Error('disk error')
      if (locked && at === 'restore projects.json') throw new Error('EBUSY')
    }
    for (let start = 0; start < 2; start++) {
      const stuck = await resumeMove(data, { platform, step }).catch((error: unknown) => error)
      expect(stuck).toBeInstanceOf(StuckError)
      expect(stuckMessage(stuck as StuckError)).toContain(state('projects.json'))
    }
    locked = false
    expect(await resumeMove(data, { platform, step })).toMatchObject({ id: 'move-1', ok: false })
    expect(await snapshot()).toEqual(before)
  })

  it('makes the next change even when the clean-up of the last one failed', async () => {
    await request()
    const step = (at: string): void => {
      if (at === 'clean copies') throw new Error('in use')
    }
    expect(await resumeMove(data, { platform, step })).toMatchObject({ id: 'move-1', ok: true })
    const next = path.join(root, 'third')
    await mkdir(next)
    await requestMove(data, { id: 'move-2', from: to, to: next, at: 8 })
    expect(await resumeMove(data, { platform, step })).toMatchObject({ id: 'move-2', ok: true })
    expect((await readJson(state('projects.json'))).projects[0].path).toBe(next)
  })

  it('keeps every move as it was made when another project takes the old folder', async () => {
    await request()
    await resumeMove(data, { platform })
    const file = await readJson(state('projects.json'))
    file.projects.push({ path: path.join(root, 'd'), name: 'd' })
    await writeJson(state('projects.json'), file)
    await mkdir(from, { recursive: true })
    await requestMove(data, { id: 'move-2', from: path.join(root, 'd'), to: from, at: 8 })
    expect(await resumeMove(data, { platform })).toMatchObject({ ok: true })
    const third = path.join(root, 'third')
    await mkdir(third)
    await requestMove(data, { id: 'move-3', from, to: third, at: 9 })
    expect(await resumeMove(data, { platform })).toMatchObject({ ok: true })
    expect(await storedMoves(data)).toEqual([
      { id: 'move-1', from, to, at: 7 },
      { id: 'move-2', from: path.join(root, 'd'), to: from, at: 8 },
      { id: 'move-3', from, to: third, at: 9 },
    ])
  })

  it("takes the project's own extra folder, which is no extra one from then on", async () => {
    const extra = path.join(root, 'elsewhere')
    await mkdir(extra)
    await requestMove(data, { id: 'move-1', from, to: extra, at: 7 })
    expect(await resumeMove(data, { platform })).toMatchObject({ ok: true })
    const [project] = (await readJson(state('projects.json'))).projects
    expect(project.path).toBe(extra)
    expect(project).not.toHaveProperty('folders')
  })

  it('does not begin without the space for both copies, and says how much is missing', async () => {
    const before = await snapshot()
    const move = { from, to, platform }
    const all = await missingSpace(data, move, async () => 0)
    expect(all).toBeGreaterThan(0)
    expect(await missingSpace(data, move, async () => all)).toBe(0)
    expect(await missingSpace(data, move, async () => all - 5)).toBe(5)
    await request()
    const steps: string[] = []
    const result = await resumeMove(data, {
      platform,
      free: async () => 0,
      step: (name) => void steps.push(name),
    })
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/\d+(\.\d+)? MB/) })
    expect(steps.filter((name) => !name.startsWith('clean'))).toEqual([])
    expect(await snapshot()).toEqual(before)
  })

  it('says that the disk is full, whether it went back or cannot end', async () => {
    const full = () => Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' })
    for (const at of [
      'stage sessions.json',
      'apply write sessions.json',
      'database commit threads.db',
    ]) {
      await again()
      await request()
      const step = (name: string): void => {
        if (name === at) throw full()
      }
      const result = await resumeMove(data, { platform, step })
      expect(result, at).toMatchObject({ ok: false, error: t('project.folderDiskFull') })
    }
    const sqlite = Object.assign(new Error('database or disk is full'), { errcode: 13 })
    for (const state of ['back', 'forward'] as const) {
      for (const cause of [full(), sqlite]) {
        expect(stuckMessage(new StuckError('/x', cause, state))).toBe(t('project.folderStuckFull'))
      }
    }
  })

  it.each(['', '{"version":1,"mov', '{"version":1,"moves":[{"id":1}]}'])(
    'goes on with an empty list when the list of changes is %j',
    async (text) => {
      await writeFile(state('project-moves.json'), text)
      const log: string[] = []
      await request()
      const options = { platform, log: (_: string, message: string) => void log.push(message) }
      expect(await resumeMove(data, options)).toMatchObject({ ok: true })
      expect(await storedMoves(data)).toEqual([{ id: 'move-1', from, to, at: 7 }])
      const kept = (await readdir(path.join(data, 'state'))).filter((name) =>
        name.startsWith('project-moves.json.corrupt-'),
      )
      expect(kept).toHaveLength(1)
      expect(await readFile(state(kept[0]!), 'utf8')).toBe(text)
      expect(log).toHaveLength(1)
    },
  )

  it('changes nothing when a database cannot be read', async () => {
    await writeFile(state('usage.db'), 'not a database, though it is long enough to be read as one')
    const before = await snapshot()
    await request()
    const result = await resumeMove(data, { platform })
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(state('usage.db')) })
    expect(await snapshot()).toEqual(before)
  })

  it('changes nothing when a file cannot be read', async () => {
    await writeFile(state('routines.json'), '{ broken')
    const before = await snapshot()
    await request()
    expect(await resumeMove(data, { platform })).toMatchObject({ ok: false })
    expect(await snapshot()).toEqual(before)
  })

  it('checks the new folder again before it starts', async () => {
    const before = await snapshot()
    await request()
    await rm(to, { recursive: true })
    expect(await resumeMove(data, { platform })).toMatchObject({ ok: false })
    expect(await snapshot()).toEqual(before)
  })

  it.each(['EACCES', 'EPERM', 'EBUSY', 'EIO'] as const)(
    'preserves project-move-request.json and surfaces %s instead of deleting it (#12423)',
    async (code) => {
      const before = await snapshot()
      await request()
      const reqFile = state('project-move-request.json')
      const reqText = await readFile(reqFile, 'utf8')
      const ioError = Object.assign(new Error(`${code}: cannot read request`), { code })

      await expect(
        resumeMove(data, {
          platform,
          readRequestFile: async () => {
            throw ioError
          },
        }),
      ).rejects.toBe(ioError)

      expect(await movePending(data)).toBe(true)
      expect(await readFile(reqFile, 'utf8')).toBe(reqText)
      expect(await lastMove(data)).toBeNull()
      expect((await readJson(state('projects.json'))).projects[0].path).toBe(from)

      // Once readable again, the preserved request completes normally.
      expect(await resumeMove(data, { platform })).toMatchObject({ id: 'move-1', ok: true })
      expect(await movePending(data)).toBe(false)
      expect(await lastMove(data)).toMatchObject({ id: 'move-1', ok: true })
      expect((await readJson(state('projects.json'))).projects[0].path).toBe(to)
      expect(before).not.toEqual(await snapshot())
    },
  )

  it.skipIf(!CAN_TEST_CHMOD)(
    'preserves chmod 000 project-move-request.json and completes the move once permissions return (#12423)',
    async () => {
      await request()
      const reqFile = state('project-move-request.json')
      await chmod(reqFile, 0o000)
      try {
        expect(await movePending(data)).toBe(true)
        await expect(resumeMove(data, { platform })).rejects.toMatchObject({ code: 'EACCES' })
        expect(await movePending(data)).toBe(true)
        expect(await lastMove(data)).toBeNull()
        expect((await readJson(state('projects.json'))).projects[0].path).toBe(from)
      } finally {
        await chmod(reqFile, 0o644)
      }

      expect(await resumeMove(data, { platform })).toMatchObject({ id: 'move-1', ok: true })
      expect(await movePending(data)).toBe(false)
      expect(await lastMove(data)).toMatchObject({ id: 'move-1', ok: true })
      expect((await readJson(state('projects.json'))).projects[0].path).toBe(to)
    },
  )

  it.each(['{ broken', '{"id":123}'])(
    'removes malformed project-move-request.json (%s) and returns null (#12423)',
    async (broken) => {
      const reqFile = state('project-move-request.json')
      await writeFile(reqFile, broken, 'utf8')
      expect(await movePending(data)).toBe(true)
      expect(await resumeMove(data, { platform })).toBeNull()
      expect(await movePending(data)).toBe(false)
    },
  )
})

describe('moveRefusal', () => {
  const projects = () => [
    { path: from, name: 'proj' },
    { path: path.join(root, 'other'), name: 'Other', folders: [path.join(root, 'extra')] },
  ]
  const refusal = (target: string) => moveRefusal(from, target, projects(), platform)

  it('takes a folder no project has', async () => {
    expect(await refusal(to)).toBeNull()
  })

  it('refuses another project, however its path is written', async () => {
    await mkdir(path.join(root, 'other'))
    await symlink(path.join(root, 'other'), path.join(root, 'link'), 'junction')
    for (const target of [
      path.join(root, 'other'),
      `${path.join(root, 'other')}${path.sep}`,
      path.join(root, 'link'),
    ]) {
      expect(await refusal(target)).toEqual({ reason: 'project', name: 'Other' })
    }
    if (platform === 'darwin') {
      expect(await refusal(path.join(root, 'OTHER'))).toEqual({ reason: 'project', name: 'Other' })
    }
  })

  it('refuses another project whose stored path is itself a link', async () => {
    await mkdir(path.join(root, 'real'))
    await symlink(path.join(root, 'real'), path.join(root, 'other'), 'junction')
    expect(await refusal(path.join(root, 'real'))).toEqual({ reason: 'project', name: 'Other' })
  })

  it('refuses the same folder, an extra folder, nesting and what is no folder', async () => {
    await mkdir(path.join(from, 'sub'), { recursive: true })
    await mkdir(path.join(root, 'extra'))
    await mkdir(path.join(root, 'other'))
    await writeFile(path.join(root, 'file'), '')
    expect(await refusal(from)).toEqual({ reason: 'same' })
    expect(await refusal(path.join(from, 'sub'))).toEqual({ reason: 'inside' })
    expect(await refusal(path.join(root, 'code'))).toEqual({ reason: 'contains' })
    expect(await refusal(path.join(root, 'extra'))).toEqual({ reason: 'extra', name: 'Other' })
    expect(await refusal(path.join(root, 'file'))).toEqual({ reason: 'missing' })
    expect(await refusal(path.join(root, 'nowhere'))).toEqual({ reason: 'missing' })
  })

  it("takes the project's own extra folder", async () => {
    const extra = path.join(root, 'elsewhere')
    await mkdir(extra)
    const own = { path: from, name: 'proj', folders: [extra] }
    expect(await moveRefusal(from, extra, [own], platform)).toBeNull()
    // Where a project inside the old folder would land, an extra folder is still in the way.
    const inside = { path: path.join(from, 'x'), name: 'x' }
    const both = { ...own, folders: [extra, path.join(extra, 'x')] }
    expect(await moveRefusal(from, extra, [both, inside], platform)).toEqual({
      reason: 'extra',
      name: 'proj',
    })
  })

  it('takes an extra folder of a project whose own folder is gone, which gives it up', async () => {
    const extra = path.join(root, 'elsewhere')
    await mkdir(extra)
    const stored = await readJson(state('projects.json'))
    const other = { path: path.join(root, 'other'), name: 'Other', folders: [extra] }
    await writeJson(state('projects.json'), { ...stored, projects: [...stored.projects, other] })
    const both = [{ path: from, name: 'proj', folders: [extra] }, other]
    await mkdir(other.path)
    expect(await moveRefusal(from, extra, both, platform)).toMatchObject({ reason: 'extra' })
    await rm(other.path, { recursive: true })
    expect(await moveRefusal(from, extra, both, platform)).toBeNull()

    await requestMove(data, { id: 'move-1', from, to: extra, at: 7 })
    expect(await resumeMove(data, { platform })).toMatchObject({ ok: true })
    const { projects: after } = await readJson(state('projects.json'))
    expect(after.filter((p: { path: string }) => p.path === extra)).toHaveLength(1)
    expect(after.at(-1)).toEqual({ path: other.path, name: 'Other' })
    expect(JSON.stringify(after.map((p: { folders?: string[] }) => p.folders))).not.toContain(
      'elsewhere',
    )
  })

  it('refuses when a project inside the old folder would land on another one', async () => {
    const inside = { path: path.join(from, 'x'), name: 'x' }
    const taken = { path: path.join(to, 'x'), name: 'Taken' }
    expect(await moveRefusal(from, to, [...projects(), inside, taken], platform)).toEqual({
      reason: 'project',
      name: 'Taken',
    })
  })
})

describe('countMove', () => {
  it('counts what follows, without writing', async () => {
    const before = await snapshot()
    expect(await countMove(data, { from, to, platform })).toEqual({
      sessions: 3,
      archivedSessions: 1,
      routines: 1,
      bots: 1,
      scripts: 1,
      memories: 1,
      artifacts: 1,
      tasks: 1,
      autofix: 1,
      projectsInside: 1,
      worktrees: [{ sessionId: 'c', path: path.join(root, 'code', 'wt') }],
      agents: [],
      agentsUnsure: [],
    })
    expect(await snapshot()).toEqual(before)
  })
})
