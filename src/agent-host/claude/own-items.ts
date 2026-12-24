// What the user installed in Claude Code themselves, turned off for one session: a Bot that takes
// only its own skills and servers leaves it out. The user's MCP servers and claude.ai connectors go
// with a strict MCP configuration; this lists the rest, which Claude Code turns off by name.

import { readdir } from 'node:fs/promises'
import path from 'node:path'

/** The name Claude Code gives the skills it syncs from the user's account. */
const ACCOUNT_SKILLS = 'anthropic-skills'

export interface OwnItemsOff {
  /** Skills by name; a plugin's do not go by this. */
  skillOverrides?: Record<string, 'off'>
  /** The user's plugins, which bring skills, commands, hooks and servers. */
  enabledPlugins?: Record<string, false>
}

async function folders(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter(
        (entry) => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()),
      )
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

/** The folders in each account's part of what Claude Code synced. */
async function synced(dir: string): Promise<string[]> {
  const accounts = await folders(dir)
  return (await Promise.all(accounts.map((name) => folders(path.join(dir, name))))).flat()
}

export async function ownItemsOff(options: {
  cwd: string
  home: string
  configDir: string
  /** The plugins the user's settings name, as Claude Code read them. */
  plugins: unknown
  /** The skill names under a folder of skills. */
  skillNames(dir: string): Promise<Iterable<string>>
}): Promise<OwnItemsOff> {
  const { cwd, home, configDir, skillNames } = options
  const [user, shared, project, projectShared, accountSkills, accountPlugins] = await Promise.all([
    skillNames(path.join(configDir, 'skills')),
    skillNames(path.join(home, '.agents', 'skills')),
    skillNames(path.join(cwd, '.claude', 'skills')),
    skillNames(path.join(cwd, '.agents', 'skills')),
    synced(path.join(configDir, 'skills', 'synced')),
    synced(path.join(configDir, 'plugins', 'synced')),
  ])
  // An override goes by name alone, so a name the project has too stays on, as the project's.
  const kept = new Set([...project, ...projectShared])
  const skills = [...user, ...shared]
    .filter((name) => !kept.has(name))
    .concat(accountSkills.map((name) => `${ACCOUNT_SKILLS}:${name}`))
  const named =
    typeof options.plugins === 'object' &&
    options.plugins !== null &&
    !Array.isArray(options.plugins)
      ? Object.keys(options.plugins)
      : []
  const plugins = [...named, ...accountPlugins.map((name) => `${name}@synced`)]
  return {
    ...(skills.length > 0
      ? { skillOverrides: Object.fromEntries(skills.map((name) => [name, 'off' as const])) }
      : {}),
    ...(plugins.length > 0
      ? { enabledPlugins: Object.fromEntries(plugins.map((id) => [id, false as const])) }
      : {}),
  }
}
