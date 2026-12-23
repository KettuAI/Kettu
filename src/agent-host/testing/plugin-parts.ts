// Test helper: the host's parts that the file, program and Git calls of plugins use, around real
// folders, with one project, one added folder and one session.

import { mkdir, realpath, rename } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { createRedactor } from '@shared/log/redact'
import type { PluginHostParts } from '../host/plugin-domains'
import type { Env } from '../find-command'
import { FilesService } from '../files'
import type { Exec } from '../git/exec'
import type { PluginActivityFact } from '../plugin-runtime/activity'
import { missingPermission, type PluginApiCall, type PluginDomain } from '../plugin-runtime/call'
import { processControl } from '../process-tree'
import { tempFolder } from './temp'

export const testPlatform: Platform = process.platform as Platform

const noGit: Exec = async () => ({
  code: null,
  stdout: '',
  stderr: '',
  failure: 'not-found',
  message: 'git is not installed',
})

export interface PluginParts {
  parts: PluginHostParts
  /** The user's home, with everything else below it. */
  home: string
  data: string
  project: string
  /** A folder the user added to the project. */
  added: string
  outside: string
  scratch: string
  trashed: string[]
  told: { pluginId: string; name: string; payload: Record<string, unknown> }[]
  facts: PluginActivityFact[]
  loaded: Set<string>
  env: Env
  launched: number[]
}

/** Folders of a user with a project `app`, a session `s1` without a project, and Kettu's data. */
export async function pluginParts({ exec = noGit }: { exec?: Exec } = {}): Promise<PluginParts> {
  const home = await realpath(await tempFolder('kettu-plugin-'))
  const at = (...names: string[]) => path.join(home, ...names)
  const [data, project, added, outside] = [at('data'), at('app'), at('shared'), at('outside')]
  const scratch = path.join(data, 'scratch', 'scratch-2026-12-22-aaaaaa')
  for (const folder of [data, project, added, outside, scratch, at('trash')]) {
    await mkdir(folder, { recursive: true })
  }
  const trashed: string[] = []
  const trash = async (paths: string[]): Promise<void> => {
    for (const item of paths) {
      trashed.push(item)
      await rename(item, at('trash', `${trashed.length}-${path.basename(item)}`))
    }
  }
  const files = new FilesService({
    exec,
    platform: testPlatform,
    media: async () => null,
    describeMedia: async () => null,
    trash,
  })
  const record = { path: project, name: 'App', folders: [added] }
  const loaded = new Set(['p', 'q'])
  const env: Env = { PATH: process.env.PATH, HOME: home }
  const told: PluginParts['told'] = []
  const launched: number[] = []
  const parts = {
    platform: testPlatform,
    homeDir: home,
    userDataPath: data,
    files,
    git: null,
    projects: {
      named: () => [record],
      find: (folder: string) =>
        [record.path, ...record.folders].includes(folder) ? record : undefined,
    },
    sessions: {
      // `private` is a Bot's own work, which no plugin knows of.
      sessionFolder: (id: string) => (id === 's1' || id === 'private' ? scratch : null),
      pluginSessions: { knows: (id: string) => id === 's1' },
      title: () => 'Fix the payroll export',
      worktreeProject: () => null,
    },
    agents: { ids: () => ['codex'], configFolder: () => at('moved-codex') },
    plugins: {
      dataDir: (id: string) => path.join(data, 'marketplace', 'kettu-plugins', id, 'data'),
    },
    pluginHost: {
      loaded: (id: string) => loaded.has(id),
      holders: () => [...loaded],
    },
    processes: {
      control: processControl(testPlatform),
      launched: ({ pid }: { pid: number }) => launched.push(pid),
      active: () => {},
      reap: async () => {},
    },
    trash,
    tell: (pluginId: string, name: string, payload: unknown) =>
      told.push({ pluginId, name, payload: payload as Record<string, unknown> }),
    env: { agentEnv: () => env, ready: async () => {} },
    redact: createRedactor({ home, platform: testPlatform }),
    log: () => {},
  } as unknown as PluginHostParts
  return {
    parts,
    home,
    data,
    project,
    added,
    outside,
    scratch,
    trashed,
    told,
    facts: [],
    loaded,
    env,
    launched,
  }
}

/** Runs a call of `domain` as the gate does: refused without its permission, facts kept. */
export function caller(
  domain: PluginDomain,
  facts: PluginActivityFact[],
  permissions: readonly string[],
  pluginId = 'p',
) {
  return async <T = Record<string, unknown>>(name: string, ...args: unknown[]): Promise<T> => {
    const call: PluginApiCall | undefined = domain.calls[name]
    if (!call) throw new Error(`No call ${name}`)
    const missing = missingPermission(call.permission, permissions)
    if (missing !== null) throw new Error(`needs ${missing}`)
    // Both ways as they cross to and from the script.
    const result = await call.run(
      { pluginId, permissions, record: (fact) => facts.push(fact) },
      JSON.parse(JSON.stringify(args)) as unknown[],
    )
    return JSON.parse(JSON.stringify(result ?? null)) as T
  }
}
