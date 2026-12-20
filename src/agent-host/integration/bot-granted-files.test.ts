// End-to-end host security boundary tests for Bot-granted file read/stat/list/media access
// (#7893): verifies Bot main and sibling chats can read files inside explicitly granted folders
// and projects on the same host, while strictly rejecting unauthorized folders, sibling prefixes,
// traversal, symlink escapes, mismatched hosts, writes/mutations, and non-Bot sessions.

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import { startTestHost, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function setupEnv() {
  const server = new FakeAppServer()
  server.on('turn/start', (_params, self) => {
    const turnId = self.nextTurnId()
    return { turn: turn(turnId) }
  })
  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()
  await window.request('projects.add', { path: host.project })

  const sandbox = await makeTempDir('kettu-bot-grants-')
  const grantedFolder = path.join(sandbox, 'extra-docs')
  const siblingPrefixFolder = path.join(sandbox, 'extra-docs-2')
  const outsideFolder = path.join(sandbox, 'outside')
  const remoteOnlyFolder = path.join(sandbox, 'remote-only')

  await Promise.all([
    mkdir(path.join(grantedFolder, 'sub'), { recursive: true }),
    mkdir(siblingPrefixFolder, { recursive: true }),
    mkdir(outsideFolder, { recursive: true }),
    mkdir(remoteOnlyFolder, { recursive: true }),
  ])

  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64',
  )

  await Promise.all([
    writeFile(path.join(grantedFolder, 'notes.md'), '# Granted Notes\n', 'utf8'),
    writeFile(path.join(grantedFolder, 'sub', 'report.pdf'), '%PDF-1.7\nhello\n', 'utf8'),
    writeFile(path.join(grantedFolder, 'sub', 'chart.png'), png1x1),
    writeFile(path.join(siblingPrefixFolder, 'secret.md'), 'sibling-secret\n', 'utf8'),
    writeFile(path.join(outsideFolder, 'secret.md'), 'outside-secret\n', 'utf8'),
    writeFile(path.join(remoteOnlyFolder, 'remote.md'), 'remote-secret\n', 'utf8'),
  ])

  // Symlinks inside grantedFolder pointing outside its boundary
  await symlink(path.join(outsideFolder, 'secret.md'), path.join(grantedFolder, 'escape-file.md'))
  await symlink(outsideFolder, path.join(grantedFolder, 'escape-dir'))

  return {
    host,
    window,
    sandbox,
    grantedFolder,
    siblingPrefixFolder,
    outsideFolder,
    remoteOnlyFolder,
  }
}

describe('Bot-granted reply file access security boundary (#7893)', () => {
  it('allows Bot main and sibling chats to read/stat/list/authorize media in granted folders while enforcing strict boundaries', async () => {
    const { host, window, grantedFolder, siblingPrefixFolder, outsideFolder, remoteOnlyFolder } =
      await setupEnv()

    const botA = await window.request('bots.create', {
      name: 'Docs Steward',
      handle: 'docs-steward',
      agentId: 'codex',
      grants: [
        { kind: 'folder', hostId: null, path: grantedFolder, level: 'read' },
        { kind: 'folder', hostId: 'a'.repeat(32), path: remoteOnlyFolder, level: 'read' },
      ],
    })
    const botB = await window.request('bots.create', {
      name: 'Other Bot',
      handle: 'other-bot',
      agentId: 'codex',
      grants: [],
    })

    // Start Bot A main chat, Bot A sibling chat, Bot B main chat, and a regular non-Bot session
    const { sessionId: mainSessionId } = await window.request('bots.sendMain', {
      botId: botA.id,
      text: 'Summarize granted docs',
    })
    const { chatId } = await window.request('bots.newChat', { botId: botA.id })
    const { sessionId: siblingSessionId } = await window.request('bots.sendChat', {
      botId: botA.id,
      chatId,
      text: 'Read report from sibling chat',
    })
    const { sessionId: botBSessionId } = await window.request('bots.sendMain', {
      botId: botB.id,
      text: 'Hello from Bot B',
    })
    const regularSession = await window.request('sessions.create', {
      projectPath: host.project,
      agentId: 'codex',
    })

    // 1. Bot A main chat and sibling chat can read, stat, listFolder, and open media in grantedFolder
    for (const sessionId of [mainSessionId, siblingSessionId]) {
      const read = await window.request('files.read', {
        projectPath: grantedFolder,
        path: 'notes.md',
        sessionId,
      })
      expect(read.kind).toBe('text')
      if (read.kind === 'text') expect(read.text).toBe('# Granted Notes\n')

      const st = await window.request('files.stat', {
        projectPath: grantedFolder,
        path: 'sub/report.pdf',
        sessionId,
      })
      expect(st).toEqual({ kind: 'file', path: 'sub/report.pdf' })

      const listed = await window.request('files.listFolder', {
        projectPath: grantedFolder,
        path: 'sub',
        sessionId,
      })
      expect(listed.files).toContain('sub/report.pdf')

      const pdfRead = await window.request('files.read', {
        projectPath: grantedFolder,
        path: 'sub/report.pdf',
        sessionId,
      })
      expect(pdfRead.kind).toBe('media')

      const opened = await window.request('media.open', {
        projectPath: grantedFolder,
        path: 'sub/chart.png',
        sessionId,
      })
      expect(opened.kind).toBe('granted')
    }

    // 2. Paired device can authorize Office/PDF media preview via grantSessionId while keeping
    // sessionId omitted (enabling document preview without thread-mention bypass)
    const device = host.connect({ id: 'device-1', name: 'Laptop', browser: true })
    const auth = await device.request('media.authorize', {
      projectPath: grantedFolder,
      path: 'sub/report.pdf',
      grantSessionId: mainSessionId,
    })
    expect(auth.kind).toBe('granted')

    // Device cannot authorize with a non-Bot session or another Bot's session
    await expect(
      device.request('media.authorize', {
        projectPath: grantedFolder,
        path: 'sub/report.pdf',
        grantSessionId: regularSession.id,
      }),
    ).rejects.toThrow(/No project at/i)
    await expect(
      device.request('media.authorize', {
        projectPath: grantedFolder,
        path: 'sub/report.pdf',
        grantSessionId: botBSessionId,
      }),
    ).rejects.toThrow(/No project at/i)
    device.disconnect()

    // 3. Writes / mutations stay strictly blocked on Bot-granted extra folders
    await expect(
      window.request('files.write', {
        projectPath: grantedFolder,
        path: 'notes.md',
        text: 'mutated',
        version: '0:0',
      }),
    ).rejects.toThrow(/No project at/i)
    await expect(
      window.request('files.create', {
        projectPath: grantedFolder,
        path: 'new.txt',
        kind: 'file',
      }),
    ).rejects.toThrow(/No project at/i)
    await expect(
      window.request('files.delete', {
        projectPath: grantedFolder,
        paths: ['notes.md'],
      }),
    ).rejects.toThrow(/No project at/i)

    // 4. Requests without sessionId, from regular sessions, or from another Bot are rejected
    await expect(
      window.request('files.read', {
        projectPath: grantedFolder,
        path: 'notes.md',
      }),
    ).rejects.toThrow(/No project at/i)
    await expect(
      window.request('files.read', {
        projectPath: grantedFolder,
        path: 'notes.md',
        sessionId: regularSession.id,
      }),
    ).rejects.toThrow(/No project at/i)
    await expect(
      window.request('files.read', {
        projectPath: grantedFolder,
        path: 'notes.md',
        sessionId: botBSessionId,
      }),
    ).rejects.toThrow(/No project at/i)

    // 5. Grants targeting another hostId, sibling prefix folders, and ungranted folders are rejected
    for (const [blockedRoot, file] of [
      [remoteOnlyFolder, 'remote.md'],
      [siblingPrefixFolder, 'secret.md'],
      [outsideFolder, 'secret.md'],
    ] as const) {
      await expect(
        window.request('files.read', {
          projectPath: blockedRoot,
          path: file,
          sessionId: mainSessionId,
        }),
      ).rejects.toThrow(/No project at/i)
      await expect(
        window.request('files.stat', {
          projectPath: blockedRoot,
          path: file,
          sessionId: mainSessionId,
        }),
      ).rejects.toThrow(/No project at/i)
    }

    // 6. Path traversal and symlinks escaping grantedFolder are rejected by FilesService.resolveInside
    for (const escapeRel of [
      '../outside/secret.md',
      'sub/../../outside/secret.md',
      'escape-file.md',
      'escape-dir/secret.md',
    ]) {
      await expect(
        window.request('files.read', {
          projectPath: grantedFolder,
          path: escapeRel,
          sessionId: mainSessionId,
        }),
      ).rejects.toThrow()
      await expect(
        window.request('files.stat', {
          projectPath: grantedFolder,
          path: escapeRel,
          sessionId: mainSessionId,
        }),
      ).rejects.toThrow()
    }

    // 7. Revoking the grant immediately blocks further reads
    await window.request('bots.update', {
      botId: botA.id,
      changes: { grants: [] },
    })
    await expect(
      window.request('files.read', {
        projectPath: grantedFolder,
        path: 'notes.md',
        sessionId: mainSessionId,
      }),
    ).rejects.toThrow(/No project at/i)
  })

  it('rejects cross-host bot_work raw botId collision in isGrantedReadRootForSession (#7893)', async () => {
    const { host, window, grantedFolder } = await setupEnv()
    const bot = await window.request('bots.create', {
      name: 'Local Bot',
      handle: 'local-bot',
      agentId: 'codex',
      grants: [{ kind: 'folder', hostId: null, path: grantedFolder, level: 'read' }],
    })
    const { sessionId: mainSessionId } = await window.request('bots.sendMain', {
      botId: bot.id,
      text: 'Verify local grant',
    })

    const canonicalGranted = await realpath(grantedFolder)
    expect(await host.host.bots.isGrantedReadRootForSession(mainSessionId, canonicalGranted)).toBe(
      true,
    )

    // Stub sessions.botRefOf to simulate a cross-host bot_work session whose raw botId happens
    // to match our local Bot's id, but whose homeHostId points to a remote host.
    const spy = vi.spyOn(host.host.sessions, 'botRefOf').mockImplementation((sid) => {
      if (sid === 'cross-host-work-session') {
        return {
          botId: bot.id,
          role: 'work',
          homeHostId: 'b'.repeat(32),
        }
      }
      if (sid === 'same-host-work-session') {
        return {
          botId: bot.id,
          role: 'work',
          homeHostId: null,
        }
      }
      return null
    })

    try {
      expect(
        await host.host.bots.isGrantedReadRootForSession(
          'cross-host-work-session',
          canonicalGranted,
        ),
      ).toBe(false)
      expect(
        await host.host.bots.isGrantedReadRootForSession(
          'same-host-work-session',
          canonicalGranted,
        ),
      ).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })

  it('resolves project and computer grants (and never ungranted outside folders) in isGrantedReadRootForSession (#7893)', async () => {
    const { host, window, sandbox, outsideFolder } = await setupEnv()
    const extraProjectFolder = path.join(sandbox, 'project-extra-folder')
    const unregProjectPath = path.join(sandbox, 'unregistered-project')
    await Promise.all([
      mkdir(extraProjectFolder, { recursive: true }),
      mkdir(unregProjectPath, { recursive: true }),
    ])
    await window.request('projects.update', {
      path: host.project,
      folders: [host.project, extraProjectFolder],
    })

    const [canonicalProject, canonicalExtra, canonicalUnreg, canonicalOutside] = await Promise.all([
      realpath(host.project),
      realpath(extraProjectFolder),
      realpath(unregProjectPath),
      realpath(outsideFolder),
    ])

    // 1. Project grant covering registered project (with its extra folder) and an explicit project path
    const projectBot = await window.request('bots.create', {
      name: 'Project Bot',
      handle: 'project-bot',
      agentId: 'codex',
      grants: [
        { kind: 'project', hostId: null, path: host.project, level: 'read' },
        { kind: 'project', hostId: null, path: unregProjectPath, level: 'read' },
      ],
    })
    const { sessionId: projectSession } = await window.request('bots.sendMain', {
      botId: projectBot.id,
      text: 'Check project grants',
    })

    expect(await host.host.bots.isGrantedReadRootForSession(projectSession, canonicalProject)).toBe(
      true,
    )
    expect(await host.host.bots.isGrantedReadRootForSession(projectSession, canonicalExtra)).toBe(
      true,
    )
    expect(await host.host.bots.isGrantedReadRootForSession(projectSession, canonicalUnreg)).toBe(
      true,
    )
    expect(await host.host.bots.isGrantedReadRootForSession(projectSession, canonicalOutside)).toBe(
      false,
    )

    // 2. Computer grant covers registered projects and their folders, never arbitrary outside folders
    const computerBot = await window.request('bots.create', {
      name: 'Computer Bot',
      handle: 'computer-bot',
      agentId: 'codex',
      grants: [{ kind: 'computer', hostId: null, level: 'read' }],
    })
    const { sessionId: computerSession } = await window.request('bots.sendMain', {
      botId: computerBot.id,
      text: 'Check computer grant',
    })

    expect(
      await host.host.bots.isGrantedReadRootForSession(computerSession, canonicalProject),
    ).toBe(true)
    expect(await host.host.bots.isGrantedReadRootForSession(computerSession, canonicalExtra)).toBe(
      true,
    )
    expect(await host.host.bots.isGrantedReadRootForSession(computerSession, canonicalUnreg)).toBe(
      false,
    )
    expect(
      await host.host.bots.isGrantedReadRootForSession(computerSession, canonicalOutside),
    ).toBe(false)
  })
})
