// Which skills each thread sees. app-server keeps Kettu's skill folders for the whole process, so
// what one thread was given shows in every other: each thread turns off those that are not its own.

import { readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { SessionOptions } from '../connection'
import type { SkillMetadata } from './protocol'

export interface SkillPlan {
  /** The thread's own folders; null when nobody said, as for a hidden read of the options. */
  roots: readonly string[] | null
  /** Every folder app-server had when the plan was made. */
  seen: ReadonlySet<string>
  /** The `SKILL.md` files the thread turns off. */
  off: readonly string[]
}

interface Opened {
  cwd: string
  options: SessionOptions
  plan: SkillPlan
  /** Whether app-server can load it again: it saves a new thread only with its first turn. */
  saved: boolean
}

export interface SkillListsDeps {
  setRoots(roots: string[]): Promise<unknown>
  /** The skills Codex finds for a folder. */
  list(cwd: string): Promise<SkillMetadata[]>
  isClosed(): boolean
  log(message: string): void
}

function within(file: string, root: string): boolean {
  const relative = path.relative(root, file)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/** The `SKILL.md` of a skill's folder, under the folder's own path and its real one. */
async function skillFile(folder: string): Promise<string[]> {
  const real = await realpath(folder).catch(() => folder)
  return [...new Set([folder, real])].map((base) => path.join(base, 'SKILL.md'))
}

/** The `SKILL.md` files of a folder of skills, under the folder's own path and its real one. */
async function skillFiles(root: string): Promise<string[]> {
  try {
    const [entries, real] = await Promise.all([
      readdir(root, { withFileTypes: true }),
      realpath(root),
    ])
    return entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .flatMap((entry) =>
        [...new Set([root, real])].map((base) => path.join(base, entry.name, 'SKILL.md')),
      )
  } catch {
    return []
  }
}

export class SkillLists {
  /** Every folder a thread asked for. It only grows, so no open thread loses one of its own. */
  private readonly known = new Set<string>()
  private readonly threads = new Map<string, Opened>()
  /** The last set sent, or being sent: threads opened together wait for the same one. */
  private sending: { size: number; done: Promise<void> } = { size: 0, done: Promise.resolve() }
  /** What changes the folders and what reads them, one after the other. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: SkillListsDeps) {}

  /** Gives app-server the thread's folders, and answers what the thread must turn off. */
  async plan(cwd: string, options: SessionOptions): Promise<SkillPlan> {
    const roots = options.skillRoots ?? null
    for (const root of roots ?? []) this.known.add(root)
    await this.send()
    const seen = new Set(this.known)
    if (roots === null) return { roots, seen, off: [] }
    const own = new Set(roots)
    const others = [...seen].filter((root) => !own.has(root))
    const [foreign, linked, installed] = await Promise.all([
      Promise.all(others.map(skillFiles)),
      Promise.all((options.skillsOff ?? []).map(skillFile)),
      options.leaveOwnOut ? this.installed(cwd, seen) : [],
    ])
    return { roots, seen, off: [...new Set([...foreign.flat(), ...linked.flat(), ...installed])] }
  }

  opened(
    threadId: string,
    cwd: string,
    options: SessionOptions,
    plan: SkillPlan,
    saved = true,
  ): void {
    this.threads.set(threadId, { cwd, options, plan, saved })
  }

  /**
   * Starts a turn, which is when app-server reads the thread's skills. Folders that came since the
   * thread was opened are set aside for that moment, as nothing in the thread turns them off.
   */
  startTurn<T>(threadId: string, start: () => Promise<T>): Promise<T> {
    return this.alone(async () => {
      const stale = this.stale(threadId)
      if (stale) await this.set([...stale.plan.seen])
      try {
        const answer = await start()
        const opened = this.threads.get(threadId)
        if (opened) opened.saved = true
        return answer
      } finally {
        if (stale && !this.deps.isClosed()) await this.set([...this.known])
      }
    })
  }

  closed(threadId: string): void {
    this.threads.delete(threadId)
  }

  rootsOf(threadId: string): readonly string[] | undefined {
    return this.threads.get(threadId)?.plan.roots ?? undefined
  }

  /** How the thread was opened, when app-server got folders since that it does not turn off. */
  stale(threadId: string): Opened | null {
    const opened = this.threads.get(threadId)
    if (!opened || opened.plan.roots === null) return null
    const { seen } = opened.plan
    return [...this.known].some((root) => !seen.has(root)) ? opened : null
  }

  /** The skills of a process-wide list that the thread has. */
  visible(threadId: string, skills: SkillMetadata[]): SkillMetadata[] {
    const plan = this.threads.get(threadId)?.plan
    if (!plan || plan.roots === null) return skills
    const own = new Set(plan.roots)
    const others = [...this.known].filter((root) => !own.has(root))
    const off = new Set(plan.off)
    return skills.filter(
      (skill) => !off.has(skill.path) && !others.some((root) => within(skill.path, root)),
    )
  }

  /** The user's own skills, not the project's, Codex's or Kettu's. */
  private async installed(cwd: string, roots: ReadonlySet<string>): Promise<string[]> {
    try {
      const real = await Promise.all([...roots].map((root) => realpath(root).catch(() => root)))
      const kettu = [...roots, ...real]
      return (await this.deps.list(cwd))
        .filter((skill) => skill.scope === 'user')
        .map((skill) => skill.path)
        .filter((file) => !kettu.some((root) => within(file, root)))
    } catch (error) {
      if (this.deps.isClosed()) throw error
      this.deps.log(`Could not list Codex's skills: ${(error as Error).message}`)
      return []
    }
  }

  private send(): Promise<void> {
    if (this.sending.size === this.known.size) return this.sending.done
    const done = this.alone(() => this.set([...this.known]))
    this.sending = { size: this.known.size, done }
    return done
  }

  private async set(roots: string[]): Promise<void> {
    try {
      await this.deps.setRoots(roots)
    } catch (error) {
      if (this.deps.isClosed()) throw error
      // A Codex without the request runs without Kettu's skills.
      this.deps.log(`Could not give Codex Kettu's skills: ${(error as Error).message}`)
    }
  }

  private alone<T>(run: () => Promise<T>): Promise<T> {
    const done = this.queue.then(run)
    this.queue = done.catch(() => {})
    return done
  }
}
