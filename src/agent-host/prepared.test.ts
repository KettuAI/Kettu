import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Platform } from '@shared/platform'
import { settingsTargets, watchSettings } from './prepared'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function testPlatform(): Platform {
  if (process.platform === 'win32') return 'win32'
  if (process.platform === 'darwin') return 'darwin'
  return 'linux'
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Writes settings in one go. An asynchronous write empties the file first, and a watcher that
 * looks in between rightly counts the empty file as a change of its own.
 */
function writeSettings(file: string, content: string): void {
  writeFileSync(file, content)
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('watchSettings', () => {
  it('ignores .pi/settings.json.lock churn while firing on real .pi/settings.json changes', async () => {
    const root = await makeTempDir('kettu-prepared-pi-')
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    const piDir = path.join(project, '.pi')
    const settingsFile = path.join(piDir, 'settings.json')
    const lockFile = path.join(piDir, 'settings.json.lock')
    await mkdir(path.join(home, '.pi', 'agent'), { recursive: true })
    await mkdir(piDir, { recursive: true })
    writeSettings(settingsFile, '{"model":"a"}\n')

    const targets = settingsTargets('pi', project, () => undefined, home, testPlatform())
    let changes = 0
    const unwatch = watchSettings(
      targets,
      () => {
        changes += 1
      },
      30,
      () => {},
    )

    try {
      // Simulate Pi creating and removing a lock file while reading project settings.
      await writeFile(lockFile, '12345')
      await unlink(lockFile)
      await writeFile(lockFile, '67890')
      await unlink(lockFile)
      await wait(200)
      expect(changes).toBe(0)

      // Rewriting identical settings content should also not trigger a rebuild.
      writeSettings(settingsFile, '{"model":"a"}\n')
      await wait(200)
      expect(changes).toBe(0)

      // A real settings modification must trigger.
      writeSettings(settingsFile, '{"model":"b"}\n')
      await vi.waitFor(() => expect(changes).toBe(1), { timeout: 10_000 })

      // Further lock file churn after the real change still must not trigger.
      await writeFile(lockFile, '99999')
      await unlink(lockFile)
      await wait(200)
      expect(changes).toBe(1)

      // Removing the settings file must trigger.
      await unlink(settingsFile)
      await vi.waitFor(() => expect(changes).toBe(2), { timeout: 10_000 })
    } finally {
      unwatch()
    }
  })

  it('re-attaches the inner .pi watcher when .pi is created later without firing on empty dir or lockfiles', async () => {
    const root = await makeTempDir('kettu-prepared-pi-late-')
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    const piDir = path.join(project, '.pi')
    const settingsFile = path.join(piDir, 'settings.json')
    const lockFile = path.join(piDir, 'settings.json.lock')
    await mkdir(path.join(home, '.pi', 'agent'), { recursive: true })
    await mkdir(project, { recursive: true })

    const targets = settingsTargets('pi', project, () => undefined, home, testPlatform())
    let changes = 0
    const unwatch = watchSettings(
      targets,
      () => {
        changes += 1
      },
      30,
      () => {},
    )

    try {
      // Creating .pi alone (or with only a lockfile) leaves settings.json absent -> no rebuild.
      await mkdir(piDir, { recursive: true })
      await writeFile(lockFile, 'pid')
      await unlink(lockFile)
      await wait(250)
      expect(changes).toBe(0)

      // Creating settings.json inside the newly watched .pi directory must now trigger.
      writeSettings(settingsFile, '{"provider":"openai"}\n')
      await vi.waitFor(() => expect(changes).toBe(1), { timeout: 10_000 })
    } finally {
      unwatch()
    }
  })

  it('fires when .pi and .pi/settings.json are created together', async () => {
    const root = await makeTempDir('kettu-prepared-pi-together-')
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    const piDir = path.join(project, '.pi')
    await mkdir(path.join(home, '.pi', 'agent'), { recursive: true })
    await mkdir(project, { recursive: true })

    const targets = settingsTargets('pi', project, () => undefined, home, testPlatform())
    let changes = 0
    const unwatch = watchSettings(
      targets,
      () => {
        changes += 1
      },
      30,
      () => {},
    )

    try {
      await mkdir(piDir, { recursive: true })
      writeSettings(path.join(piDir, 'settings.json'), '{"enabled":true}\n')
      await vi.waitFor(() => expect(changes).toBe(1), { timeout: 10_000 })
    } finally {
      unwatch()
    }
  })

  it('ignores unrelated sibling files inside .claude, .codex, and .opencode while detecting real config edits', async () => {
    const cases = [
      {
        agentId: 'claude-code' as const,
        subDir: '.claude',
        noiseFile: 'session.lock',
        configFile: 'settings.json',
        content: '{"permissions":{}}\n',
      },
      {
        agentId: 'codex' as const,
        subDir: '.codex',
        noiseFile: 'state.lock',
        configFile: 'config.toml',
        content: 'model = "gpt-5"\n',
      },
      {
        agentId: 'opencode' as const,
        subDir: '.opencode',
        noiseFile: 'cache.lock',
        configFile: 'opencode.json',
        content: '{"model":"test"}\n',
      },
    ]

    for (const tc of cases) {
      const root = await makeTempDir(`kettu-prepared-${tc.agentId}-`)
      const home = path.join(root, 'home')
      const project = path.join(root, 'project')
      const nested = path.join(project, tc.subDir)
      await mkdir(home, { recursive: true })
      await mkdir(nested, { recursive: true })

      const targets = settingsTargets(tc.agentId, project, () => undefined, home, testPlatform())
      let changes = 0
      const unwatch = watchSettings(
        targets,
        () => {
          changes += 1
        },
        30,
        () => {},
      )

      try {
        const noise = path.join(nested, tc.noiseFile)
        await writeFile(noise, 'lock')
        await unlink(noise)
        await wait(200)
        expect(changes).toBe(0)

        writeSettings(path.join(nested, tc.configFile), tc.content)
        await vi.waitFor(() => expect(changes).toBe(1), { timeout: 10_000 })
      } finally {
        unwatch()
      }
    }
  })

  it('stops startup reconciliation once unwatched', async () => {
    const root = await makeTempDir('kettu-prepared-unwatch-')
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    const piDir = path.join(project, '.pi')
    await mkdir(path.join(home, '.pi', 'agent'), { recursive: true })
    await mkdir(project, { recursive: true })

    const targets = settingsTargets('pi', project, () => undefined, home, testPlatform())
    let changes = 0
    const unwatch = watchSettings(
      targets,
      () => {
        changes += 1
      },
      30,
      () => {},
    )

    unwatch()
    await mkdir(piDir, { recursive: true })
    writeSettings(path.join(piDir, 'settings.json'), '{"provider":"openai"}\n')
    await wait(250)
    expect(changes).toBe(0)
  })
})
