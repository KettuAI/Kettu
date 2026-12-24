// Host persistence for per-Skill last-used and disabled timestamps.

import path from 'node:path'
import type { MarketSkill, SkillUsageEntry, SkillUsageSnapshot } from '@shared/marketplace'
import { JsonFile, type LogFn } from '../storage'

export interface SkillUsageFile {
  version: 1
  trackedSince: number
  usage: Record<string, SkillUsageEntry>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function nullableTimestamp(value: unknown): number | null | undefined {
  if (value === null) return null
  const num = finiteNumber(value)
  return num !== null ? num : undefined
}

export function parseSkillUsageFile(data: Record<string, unknown>): SkillUsageFile | string {
  const trackedSince = finiteNumber(data.trackedSince)
  if (trackedSince === null) return 'trackedSince is not a number'
  if (!isRecord(data.usage)) return 'usage is not an object'
  const usage: Record<string, SkillUsageEntry> = {}
  for (const [id, raw] of Object.entries(data.usage)) {
    if (!id || !isRecord(raw)) continue
    const firstSeenAt = finiteNumber(raw.firstSeenAt)
    const lastUsedAt = nullableTimestamp(raw.lastUsedAt)
    const disabledAt = nullableTimestamp(raw.disabledAt)
    if (firstSeenAt === null || lastUsedAt === undefined || disabledAt === undefined) continue
    usage[id] = { lastUsedAt, firstSeenAt, disabledAt }
  }
  return { version: 1, trackedSince, usage }
}

export function skillUsageFile(
  userDataPath: string,
  log: LogFn,
  now: () => number = Date.now,
): JsonFile<SkillUsageFile> {
  return new JsonFile<SkillUsageFile>({
    file: path.join(userDataPath, 'state', 'skill-usage.json'),
    version: 1,
    migrations: {},
    parse: parseSkillUsageFile,
    empty: () => ({ version: 1, trackedSince: now(), usage: {} }),
    log,
  })
}

export class SkillUsageStore {
  private data: SkillUsageFile | null = null
  private loading: Promise<SkillUsageFile> | null = null
  private readonly now: () => number

  constructor(
    private readonly file: JsonFile<SkillUsageFile>,
    now: () => number = Date.now,
    /** The settings could not be read, so a skill they do not name is not gone. */
    private readonly settingsUnread: () => boolean = () => false,
  ) {
    this.now = now
  }

  private load(): Promise<SkillUsageFile> {
    if (this.data) return Promise.resolve(this.data)
    if (!this.loading) {
      this.loading = this.file.load().then((loaded) => {
        this.data = loaded
        return loaded
      })
    }
    return this.loading
  }

  private save(data: SkillUsageFile): void {
    this.file.save({
      version: 1,
      trackedSince: data.trackedSince,
      usage: Object.fromEntries(
        Object.entries(data.usage).map(([id, entry]) => [id, { ...entry }]),
      ),
    })
  }

  /** Reconciles stored usage entries with the currently installed skills and their on/off state. */
  async syncInstalled(
    skills: readonly Pick<MarketSkill, 'id' | 'on'>[],
    at = this.now(),
  ): Promise<void> {
    if (this.settingsUnread()) return
    const data = await this.load()
    const installedIds = new Set(skills.map((skill) => skill.id))
    let changed = false

    for (const id of Object.keys(data.usage)) {
      if (!installedIds.has(id)) {
        delete data.usage[id]
        changed = true
      }
    }

    for (const skill of skills) {
      const existing = data.usage[skill.id]
      if (!existing) {
        data.usage[skill.id] = {
          lastUsedAt: null,
          firstSeenAt: at,
          disabledAt: skill.on ? null : at,
        }
        changed = true
        continue
      }
      if (!skill.on && existing.disabledAt === null) {
        existing.disabledAt = at
        changed = true
      } else if (skill.on && existing.disabledAt !== null) {
        existing.disabledAt = null
        changed = true
      }
    }

    if (changed) this.save(data)
  }

  /** Records live usage for one or more installed skills resolved by `MarketSkill.name`. */
  async recordUsedByName(
    names: readonly string[],
    installed: readonly Pick<MarketSkill, 'id' | 'name' | 'on'>[],
    at = this.now(),
  ): Promise<void> {
    if (names.length === 0 || installed.length === 0) return
    const nameSet = new Set(names)
    const matched = installed.filter((skill) => nameSet.has(skill.name))
    if (matched.length === 0) return

    const data = await this.load()
    let changed = false
    for (const skill of matched) {
      const existing = data.usage[skill.id]
      if (!existing) {
        data.usage[skill.id] = {
          lastUsedAt: at,
          firstSeenAt: at,
          disabledAt: skill.on ? null : at,
        }
        changed = true
      } else if (existing.lastUsedAt === null || at > existing.lastUsedAt) {
        existing.lastUsedAt = at
        changed = true
      }
    }
    if (changed) this.save(data)
  }

  /** Returns a fresh snapshot synced against the currently installed skills. */
  async snapshot(
    installed: readonly Pick<MarketSkill, 'id' | 'on'>[],
    at = this.now(),
  ): Promise<SkillUsageSnapshot> {
    await this.syncInstalled(installed, at)
    const data = await this.load()
    return {
      trackedSince: data.trackedSince,
      usage: Object.fromEntries(
        Object.entries(data.usage).map(([id, entry]) => [id, { ...entry }]),
      ),
    }
  }

  flush(): Promise<void> {
    return this.file.flush()
  }
}
