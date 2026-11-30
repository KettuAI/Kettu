// Unit tests for optional shared `~/.gemini/config/` linking and safe unlinking.

import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  agentAgyConfigDir,
  defaultAgyConfigDir,
  detachSharedAgyConfig,
  ensureSharedAgyConfig,
  isSharedAgyConfigLinked,
} from './antigravity-config-link'
import { tempFolder } from '../agent-host/testing/temp'

describe('antigravity optional shared ~/.gemini/config linking', () => {
  it('links <agent>/.gemini/config to <home>/.gemini/config and detaches without harming source', async () => {
    const root = await tempFolder('kettu-agy-link-')
    const home = path.join(root, 'home')
    const agent = path.join(root, 'agents', 'antigravity~work')

    const source = defaultAgyConfigDir(home)
    await mkdir(source, { recursive: true })
    await writeFile(path.join(source, 'AGENTS.md'), '# Shared rules\n')

    const first = await ensureSharedAgyConfig(agent, { homeDir: home })
    expect(first.backupPath).toBeNull()
    expect(await isSharedAgyConfigLinked(agent, { homeDir: home })).toBe(true)

    const target = agentAgyConfigDir(agent)
    expect((await lstat(target)).isSymbolicLink()).toBe(true)
    expect(await readFile(path.join(target, 'AGENTS.md'), 'utf8')).toBe('# Shared rules\n')

    // Calling ensure again is idempotent.
    const second = await ensureSharedAgyConfig(agent, { homeDir: home })
    expect(second.backupPath).toBeNull()

    // Detaching unlinks the symlink and leaves the user's source `~/.gemini/config` intact.
    const detached = await detachSharedAgyConfig(agent, { recreateEmptyDir: true })
    expect(detached).toBe(true)
    expect(await isSharedAgyConfigLinked(agent, { homeDir: home })).toBe(false)
    expect((await lstat(target)).isDirectory()).toBe(true)
    expect((await lstat(target)).isSymbolicLink()).toBe(false)
    expect(await readFile(path.join(source, 'AGENTS.md'), 'utf8')).toBe('# Shared rules\n')
  })

  it('backs up non-empty isolated config before linking so user files are never lost', async () => {
    const root = await tempFolder('kettu-agy-backup-')
    const home = path.join(root, 'home')
    const agent = path.join(root, 'agents', 'antigravity~work')

    const target = agentAgyConfigDir(agent)
    await mkdir(target, { recursive: true })
    await writeFile(path.join(target, 'AGENTS.md'), '# Isolated rules\n')

    const result = await ensureSharedAgyConfig(agent, { homeDir: home })
    expect(result.backupPath).not.toBeNull()
    expect(await readFile(path.join(result.backupPath!, 'AGENTS.md'), 'utf8')).toBe(
      '# Isolated rules\n',
    )

    const geminiEntries = await readdir(path.join(agent, '.gemini'))
    expect(geminiEntries.some((name) => name.startsWith('config.isolated-backup-'))).toBe(true)
  })
})
