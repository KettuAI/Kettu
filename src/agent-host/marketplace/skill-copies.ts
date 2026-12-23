// The unpacked copies of the .zip archives whose skills or plugin are being added. The check of an
// archive writes what it read here once, and the preview and the install read that copy, so an
// archive changed in between cannot bring in anything unchecked. A copy goes once its skills are
// installed or its plugin was read, when the user cancels, after a while without use, and with the
// host.

import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { HostError } from '../errors'
import { t } from '../i18n'
import { logText } from '../localized-error'
import type { LogFn } from '../storage'
import { modeOf } from './community'

/** How long a copy stays after it was last read. */
export const SKILL_COPY_MS = 30 * 60_000

/** What writing a file fails with when another entry has its path, or a folder's of it. */
const CLASHES = new Set(['EEXIST', 'EISDIR', 'ENOTDIR'])

/** A file of an archive; `runs` is set for one the archive marks as a program. */
export interface UnpackedFile {
  path: string
  data: Buffer
  runs?: true
}

/** An archive's files as the check read them, and the folders of what can be added from it. */
export interface CheckedArchive {
  /** The archive on the host. */
  archive: string
  /** The archive's own name, for a top-level skill whose name cannot be used. */
  name: string
  files: readonly UnpackedFile[]
  skills: readonly string[]
}

/** Keeps a checked archive's files and answers with the folder they are in. */
export type KeepArchive = (checked: CheckedArchive) => Promise<string>

/** A skill's folder in a copy. */
export interface CopiedSkill {
  folder: string
  name: string
  /** Where the skill came from: the archive, with its folder inside when it is not the top one. */
  from: string
}

interface Copy {
  dir: string
  /** The skills not installed yet, by folder. */
  skills: Map<string, CopiedSkill>
  timer: NodeJS.Timeout
}

export class SkillCopies {
  private readonly copies = new Map<string, Copy>()
  /** The removal of what a host that crashed left behind, which the first copy waits for. */
  private readonly swept: Promise<void>

  constructor(
    private readonly root: string,
    private readonly log: LogFn,
    private readonly keptMs = SKILL_COPY_MS,
  ) {
    this.swept = this.remove(root)
  }

  readonly keep: KeepArchive = async ({ archive, name, files, skills }) => {
    await this.swept
    const id = randomUUID()
    const dir = path.join(this.root, id)
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      for (const file of files) {
        const target = path.resolve(dir, ...file.path.split('/'))
        if (!target.startsWith(dir + path.sep)) {
          throw new HostError('invalid_params', t('marketSkills.outside', { path: file.path }))
        }
        await mkdir(path.dirname(target), { recursive: true })
        // Two names that are one file on this disk would leave another file than was checked.
        await writeFile(target, file.data, {
          flag: 'wx',
          mode: file.runs ? 0o755 : modeOf(file.data),
        })
      }
    } catch (error) {
      await this.remove(dir)
      if (CLASHES.has((error as NodeJS.ErrnoException).code ?? '')) {
        throw new HostError('invalid_params', 'Archive contains two entries with the same path.')
      }
      throw error
    }
    const copied = skills.map((skill): CopiedSkill => {
      const parts = skill.split('/').filter(Boolean)
      return {
        folder: path.join(dir, ...parts),
        name: parts.at(-1) ?? name,
        from: path.join(archive, ...parts),
      }
    })
    this.copies.set(id, {
      dir,
      skills: new Map(copied.map((skill) => [skill.folder, skill])),
      timer: this.expire(id),
    })
    return dir
  }

  /** The skill a folder of a copy holds; null for a folder that is no copy's. */
  find(folder: string): CopiedSkill | null {
    const id = this.idOf(folder)
    if (id === null) return null
    const copy = this.copies.get(id)
    const skill = copy?.skills.get(path.resolve(folder))
    if (!copy || !skill) throw new HostError('not_found', t('marketSkills.copyGone'))
    clearTimeout(copy.timer)
    copy.timer = this.expire(id)
    return skill
  }

  /** Notes that a skill was installed; its copy goes with the last one. */
  async installed(skill: CopiedSkill): Promise<void> {
    const copy = this.copies.get(this.idOf(skill.folder) ?? '')
    copy?.skills.delete(skill.folder)
    if (copy?.skills.size === 0) await this.release(skill.folder)
  }

  /** Removes the copy a folder is in; does nothing for any other folder. */
  async release(folder: string): Promise<void> {
    const id = this.idOf(folder)
    const copy = id === null ? undefined : this.copies.get(id)
    if (id === null || !copy) return
    clearTimeout(copy.timer)
    this.copies.delete(id)
    await this.remove(copy.dir)
  }

  async clear(): Promise<void> {
    await Promise.all([...this.copies.values()].map((copy) => this.release(copy.dir)))
  }

  /** The name of the copy's own folder, for a path in one. */
  private idOf(folder: string): string | null {
    const relative = path.relative(this.root, path.resolve(folder))
    if (relative === '' || path.isAbsolute(relative)) return null
    const id = relative.split(path.sep)[0]!
    return id === '..' ? null : id
  }

  private expire(id: string): NodeJS.Timeout {
    return setTimeout(() => void this.release(path.join(this.root, id)), this.keptMs).unref()
  }

  private async remove(dir: string): Promise<void> {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    } catch (error) {
      this.log('warn', `Could not remove an unpacked skill: ${logText(error)}`)
    }
  }
}
