// Clears the temporary folder of a Bot's space. An entry goes only when nothing in it changed for
// the whole time, all of it could be looked at, and no repository in it holds work of its own.
// Whatever cannot be told keeps it.

import type { Stats } from 'node:fs'
import { lstat, opendir, readdir, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { Exec } from '../git/exec'
import { repositoryHold, type FoundRepository } from './temp-repositories'

export interface TempSweepOptions {
  /** Runs git; every repository stays without it. */
  git?: Exec
  /** Why nothing may go right now, asked before each entry and again right before it goes. */
  hold?: () => string | null
  limits?: Partial<TempSweepLimits>
}

export interface TempSweepLimits {
  /** Files and folders looked at in one entry. */
  entries: number
  depth: number
  repositories: number
}

export interface TempSweep {
  removed: { name: string; bytes: number }[]
  /** Old enough to go, and why they stay; younger ones are not listed. */
  kept: { name: string; why: string }[]
  /** Why the sweep ended before it was through. */
  held?: string
}

const LIMITS: TempSweepLimits = { entries: 300_000, depth: 64, repositories: 100 }
const STATS_AT_ONCE = 32

type Scan =
  | { kind: 'old'; bytes: number; repositories: FoundRepository[] }
  | { kind: 'recent' }
  | { kind: 'unknown'; why: string }

/**
 * When an item last changed. Unpacking or moving a file keeps the date it was modified, so the
 * change time, which nothing sets back, counts too.
 */
const changedAt = (info: Stats): number => Math.max(info.mtimeMs, info.ctimeMs)

/** Looks at everything in `root` without following a link, up to the first recent change. */
async function scan(
  root: string,
  device: number,
  cutoff: number,
  limits: TempSweepLimits,
): Promise<Scan> {
  const top = await lstat(root)
  // Written so that a time that is no number counts as recent.
  const isOld = (info: Stats): boolean => changedAt(info) <= cutoff
  if (!isOld(top)) return { kind: 'recent' }
  if (!top.isDirectory()) {
    return { kind: 'old', bytes: top.isFile() ? top.size : 0, repositories: [] }
  }
  if (top.dev !== device) return { kind: 'unknown', why: 'it is on another disk' }
  const repositories: FoundRepository[] = []
  const folders = [{ at: root, depth: 0 }]
  let bytes = 0
  let seen = 0
  for (let folder = folders.pop(); folder; folder = folders.pop()) {
    const { at, depth } = folder
    if (depth > limits.depth) return { kind: 'unknown', why: 'its folders go too deep' }
    const names: string[] = []
    for await (const { name } of await opendir(at)) {
      names.push(name)
      if (++seen > limits.entries) return { kind: 'unknown', why: 'it has too many files' }
    }
    const subfolders = new Set<string>()
    for (let i = 0; i < names.length; i += STATS_AT_ONCE) {
      const batch = names.slice(i, i + STATS_AT_ONCE)
      const infos = await Promise.all(batch.map((name) => lstat(path.join(at, name))))
      for (const [j, info] of infos.entries()) {
        const name = batch[j]!
        if (!isOld(info)) return { kind: 'recent' }
        if (info.isFile()) bytes += info.size
        if (info.isDirectory()) {
          if (info.dev !== device) return { kind: 'unknown', why: 'part of it is on another disk' }
          subfolders.add(name)
          folders.push({ at: path.join(at, name), depth: depth + 1 })
        }
        if (name.toLowerCase() !== '.git') continue
        if (!info.isDirectory() && !info.isFile()) {
          return { kind: 'unknown', why: 'a repository in it is behind a link' }
        }
        repositories.push({ gitDir: path.join(at, name), tree: at })
      }
    }
    const bare = names.includes('HEAD') && subfolders.has('objects') && subfolders.has('refs')
    if (bare && path.basename(at).toLowerCase() !== '.git') {
      repositories.push({ gitDir: at, tree: null })
    }
    if (repositories.length > limits.repositories) {
      return { kind: 'unknown', why: 'it has too many repositories' }
    }
  }
  return { kind: 'old', bytes, repositories }
}

/** Sweeps `temp`, a real path, of what did not change after `cutoff`. */
export async function sweepTempFolder(
  temp: string,
  cutoff: number,
  platform: Platform,
  { git, hold, limits: given }: TempSweepOptions = {},
): Promise<TempSweep> {
  const limits = { ...LIMITS, ...given }
  const result: TempSweep = { removed: [], kept: [] }
  const { dev } = await lstat(temp)
  const names = (await readdir(temp)).sort()
  const keep = (name: string, why: string): void => void result.kept.push({ name, why })
  const bare = names.includes('HEAD') && names.includes('objects')
  if (bare || names.some((name) => name.toLowerCase() === '.git')) {
    // Its parts are no entries of their own.
    keep('.', 'the folder is a repository itself')
    return result
  }
  for (const name of names) {
    const held = hold?.()
    if (held) return { ...result, held }
    const entry = path.join(temp, name)
    try {
      const first = await scan(entry, dev, cutoff, limits)
      if (first.kind === 'recent') continue
      if (first.kind === 'unknown') {
        keep(name, first.why)
        continue
      }
      let why: string | null = null
      for (const repository of first.repositories) {
        why = await repositoryHold(git, repository, { entry, temp, platform })
        if (why !== null) break
      }
      if (why !== null) {
        keep(name, why)
        continue
      }
      // That took a while, in which something may have been written.
      const last = await scan(entry, dev, cutoff, limits)
      if (last.kind !== 'old') continue
      if ((await realpath(temp)) !== temp) return { ...result, held: 'the folder was replaced' }
      const heldNow = hold?.()
      if (heldNow) return { ...result, held: heldNow }
      const isFolder = (await lstat(entry)).isDirectory()
      await rm(entry, { recursive: isFolder, force: true })
      result.removed.push({ name, bytes: last.bytes })
    } catch (error) {
      // What is gone by now changed while it was looked at.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      keep(name, `it could not be looked at or removed: ${String(error)}`)
    }
  }
  return result
}
