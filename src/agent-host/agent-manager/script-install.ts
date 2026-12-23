// Updating a program its vendor's script installed: into the folder it is in, from the address it
// came from.

import { readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { BinaryInstalls } from '../binary-install'
import { getEnv, type Env } from '../find-command'
import type { Fetch } from '../proxy-fetch'

const REACH_MS = 5_000

export interface ScriptContext {
  platform: Platform
  env: Env
  home: string
  /** Reaches the addresses the way the script will, through the agent's own proxy if it has one. */
  fetch: Fetch
}

const realOf = (file: string): Promise<string> => realpath(file).catch(() => file)

const pathOf = (platform: Platform): typeof path.posix =>
  platform === 'win32' ? path.win32 : path.posix

/** The folders the install script puts the program into where the environment moves them. */
export function movedScriptFolders(
  installs: BinaryInstalls,
  { platform, env }: Pick<ScriptContext, 'platform' | 'env'>,
): string[] {
  return (installs.scriptFolderVariables ?? []).flatMap((name) => {
    const folder = getEnv(env, name, platform)?.trim()
    return folder ? [pathOf(platform).join(folder, 'bin')] : []
  })
}

/** Tells which of a vendor's script addresses updates a program, and keeps what it settled on. */
export class ScriptRegions {
  private readonly reached = new Map<string, string>()

  /**
   * The routes with the script that updates the copy at `program`: from the region its installer
   * noted, else the first that can be reached, and into the folder the copy is in.
   */
  async installsFor(
    installs: BinaryInstalls,
    program: string,
    ctx: ScriptContext,
  ): Promise<BinaryInstalls> {
    const regions = installs.scriptRegions
    if (!regions) return installs
    const { platform, env, home } = ctx
    const p = pathOf(platform)
    const dataFolder =
      getEnv(env, regions.variable, platform)?.trim() || p.join(home, ...regions.home)
    const noted = await readFile(p.join(dataFolder, regions.file), 'utf8').catch(() => '')
    const chosen =
      regions.scripts[noted.trim()] ?? (await this.reachable(Object.values(regions.scripts), ctx))
    const folder = p.dirname(p.dirname(await realOf(program)))
    const [variable] = installs.scriptFolderVariables ?? []
    const target =
      (variable && getEnv(env, variable, platform)?.trim()) || p.join(home, ...regions.home)
    const fold = (file: string): string =>
      platform === 'win32' ? p.resolve(file).toLowerCase() : p.resolve(file)
    const moved = variable && fold(folder) !== fold(await realOf(target))
    return {
      ...installs,
      ...chosen,
      ...(moved ? { scriptEnv: { [variable]: folder } } : {}),
    }
  }

  private async reachable<T extends { script: string; scriptWin: string }>(
    scripts: T[],
    { platform, fetch }: ScriptContext,
  ): Promise<T | undefined> {
    const urlOf = (item: T): string => (platform === 'win32' ? item.scriptWin : item.script)
    const key = scripts.map(urlOf).join(' ')
    const kept = scripts.find((item) => urlOf(item) === this.reached.get(key))
    if (kept) return kept
    for (const item of scripts) {
      const answer = await fetch(urlOf(item), {
        method: 'HEAD',
        signal: AbortSignal.timeout(REACH_MS),
      }).catch(() => null)
      if (answer?.ok) {
        // The command that runs stays the one that was shown.
        this.reached.set(key, urlOf(item))
        return item
      }
    }
    return scripts[0]
  }
}
