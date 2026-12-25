import { describe, expect, it } from 'vitest'
import {
  findProjectForPath,
  findProjectForSession,
  getProjectOwnershipIndex,
  normalizeProjectPathKey,
  ownedProjectFolders,
  pathBelongsToProject,
  projectFoldersList,
  projectHasConfiguredFolder,
  sameProjectPath,
  sessionBelongsToProject,
  type ProjectOwnershipCandidate,
} from './project-ownership'

const REMOTE_HOST_A = '0123456789abcdef0123456789abcdef'
const REMOTE_HOST_B = 'fedcba9876543210fedcba9876543210'

function onRemote(path: string, hostId = REMOTE_HOST_A): string {
  return `kettu-host:${hostId}:${path}`
}

interface TestProject extends ProjectOwnershipCandidate {
  name: string
  archivedAt?: number | null
}

describe('normalizeProjectPathKey & sameProjectPath', () => {
  it('normalizes trailing slashes and redundant separators on POSIX while preserving case', () => {
    expect(normalizeProjectPathKey('/data/dev/hdsp-ops')).toBe('\0/data/dev/hdsp-ops')
    expect(normalizeProjectPathKey('/data/dev/hdsp-ops/')).toBe('\0/data/dev/hdsp-ops')
    expect(normalizeProjectPathKey('/data/dev//hdsp-ops///')).toBe('\0/data/dev/hdsp-ops')
    expect(normalizeProjectPathKey('/')).toBe('\0/')
    expect(normalizeProjectPathKey('///')).toBe('\0/')

    expect(sameProjectPath('/data/dev/hdsp-ops', '/data/dev/hdsp-ops/')).toBe(true)
    expect(sameProjectPath('/data/dev/HDSP-Ops', '/data/dev/hdsp-ops')).toBe(false)
    expect(sameProjectPath(null, '/data/dev/hdsp-ops')).toBe(false)
    expect(sameProjectPath('', '/data/dev/hdsp-ops')).toBe(false)
  })

  it('normalizes Windows separators, casing, extended prefixes, drive roots, and UNC paths', () => {
    expect(sameProjectPath('C:\\Dev\\HDSP-Ops\\', 'c:/dev/hdsp-ops')).toBe(true)
    expect(sameProjectPath('\\\\?\\C:\\Dev\\HDSP-Ops', 'C:/dev/hdsp-ops/')).toBe(true)
    expect(sameProjectPath('C:\\', 'c:/')).toBe(true)
    expect(normalizeProjectPathKey('C:\\')).toBe('\0c:/')
    expect(sameProjectPath('\\\\Server\\Share\\HDSP-Ops\\', '\\\\server\\share\\hdsp-ops')).toBe(
      true,
    )
    expect(
      sameProjectPath('\\\\?\\UNC\\Server\\Share\\HDSP-Ops', '\\\\server\\share\\hdsp-ops\\'),
    ).toBe(true)
  })

  it('keeps the keys of ordinary POSIX and Windows paths unchanged', () => {
    for (const [path, key] of [
      ['/Users/me/Dev/Repo', '/Users/me/Dev/Repo'],
      ['/home/me/my repo/', '/home/me/my repo'],
      ['C:\\Dev\\Repo', 'c:/dev/repo'],
      ['C:/Dev/Repo/', 'c:/dev/repo'],
      ['C:\\', 'c:/'],
      ['\\\\?\\C:\\Dev\\Repo', 'c:/dev/repo'],
      ['\\\\Server\\Share\\Repo', '//server/share/repo'],
      ['\\\\?\\UNC\\Server\\Share\\Repo', '//server/share/repo'],
    ] as const) {
      expect(normalizeProjectPathKey(path)).toBe(`\0${key}`)
      expect(normalizeProjectPathKey(onRemote(path))).toBe(`${REMOTE_HOST_A}\0${key}`)
    }
  })

  it('keeps backslashes and case in POSIX paths', () => {
    expect(normalizeProjectPathKey('/tmp/a\\b/Repo/')).toBe('\0/tmp/a\\b/Repo')
    expect(sameProjectPath('/tmp/a\\b/Repo', '/tmp/a/b/repo')).toBe(false)
    expect(sameProjectPath('/tmp/a\\b/Repo', '/tmp/a\\b/repo')).toBe(false)
  })

  it('strips extended-length prefixes in any case', () => {
    expect(sameProjectPath('\\\\?\\unc\\server\\share\\repo', '\\\\server\\share\\repo')).toBe(true)
    expect(sameProjectPath('\\\\?\\Unc\\server\\share\\repo', '\\\\server\\share\\repo')).toBe(true)
    expect(sameProjectPath('\\\\?\\c:\\dev\\repo', 'C:\\Dev\\Repo')).toBe(true)
  })

  it('matches UNC paths written with forward slashes', () => {
    expect(sameProjectPath('//server/share/Repo', '\\\\server\\share\\repo')).toBe(true)
    expect(sameProjectPath('//Server/Share/Repo/', '\\\\server\\share\\repo')).toBe(true)
  })

  it('gives a bare drive the key of its root', () => {
    expect(normalizeProjectPathKey('C:')).toBe('\0c:/')
    expect(sameProjectPath('C:', 'c:\\')).toBe(true)
  })

  it('isolates identical paths across local and remote hosts', () => {
    const localPath = '/data/dev/hdsp-ops'
    const remoteA = onRemote('/data/dev/hdsp-ops', REMOTE_HOST_A)
    const remoteB = onRemote('/data/dev/hdsp-ops', REMOTE_HOST_B)

    expect(sameProjectPath(localPath, remoteA)).toBe(false)
    expect(sameProjectPath(remoteA, remoteB)).toBe(false)
    expect(sameProjectPath(remoteA, onRemote('/data/dev/hdsp-ops/', REMOTE_HOST_A))).toBe(true)
    expect(
      sameProjectPath(
        onRemote('C:\\Dev\\Ops\\', REMOTE_HOST_A),
        onRemote('c:/dev/ops', REMOTE_HOST_A),
      ),
    ).toBe(true)
  })
})

describe('projectFoldersList & projectHasConfiguredFolder', () => {
  it('always places primary path first and handles both primary-included and extra-only folders', () => {
    const extraOnly: TestProject = {
      name: 'hdsp-metadata',
      path: '/data/hdsp-metadata',
      folders: ['/data/hdsp-agent', '/data/hdsp-ops'],
    }
    expect(projectFoldersList(extraOnly)).toEqual([
      '/data/hdsp-metadata',
      '/data/hdsp-agent',
      '/data/hdsp-ops',
    ])

    const primaryFirst: TestProject = {
      name: 'hdsp-metadata',
      path: '/data/hdsp-metadata',
      folders: ['/data/hdsp-metadata', '/data/hdsp-agent', '/data/hdsp-ops'],
    }
    expect(projectFoldersList(primaryFirst)).toBe(primaryFirst.folders)
    expect(projectHasConfiguredFolder(primaryFirst, '/data/hdsp-ops/')).toBe(true)
    expect(projectHasConfiguredFolder(primaryFirst, '/data/other')).toBe(false)
  })
})

describe('primary-path precedence & deduplicated ownership (#8361)', () => {
  const projectA: TestProject = {
    name: 'hdsp-metadata',
    path: '/data/dev/code/20230919hdsp/hdsp-metadata',
    folders: [
      '/data/dev/code/20230919hdsp/hdsp-metadata',
      '/data/dev/code/20230919hdsp/hdsp-agent',
      '/data/dev/code/20230919hdsp/hdsp-ops',
    ],
  }
  const projectB: TestProject = {
    name: 'hdsp-ops',
    path: '/data/dev/code/20230919hdsp/hdsp-ops',
  }

  for (const [label, projects] of [
    ['A before B', [projectA, projectB]],
    ['B before A', [projectB, projectA]],
  ] as const) {
    it(`gives sessions and paths under Project B's primary path to B, but for those started from A (${label})`, () => {
      const sessionInB = { projectPath: '/data/dev/code/20230919hdsp/hdsp-ops' }
      const sessionInBWithTrailingSlash = { projectPath: '/data/dev/code/20230919hdsp/hdsp-ops/' }
      const sessionInBStartedFromA = {
        projectPath: '/data/dev/code/20230919hdsp/hdsp-ops',
        projectOwner: projectA.path,
      }
      const sessionInExtraAgent = {
        projectPath: '/data/dev/code/20230919hdsp/hdsp-agent',
        projectOwner: projectA.path,
      }
      const sessionInA = { projectPath: '/data/dev/code/20230919hdsp/hdsp-metadata' }

      expect(findProjectForPath(projects, projectB.path)?.name).toBe('hdsp-ops')
      expect(findProjectForPath(projects, `${projectB.path}/`)?.name).toBe('hdsp-ops')
      expect(findProjectForPath(projects, '/data/dev/code/20230919hdsp/hdsp-agent')?.name).toBe(
        'hdsp-metadata',
      )

      for (const session of [sessionInB, sessionInBWithTrailingSlash]) {
        expect(findProjectForSession(projects, session)?.name).toBe('hdsp-ops')
        expect(sessionBelongsToProject(session, projectB, projects)).toBe(true)
        expect(sessionBelongsToProject(session, projectA, projects)).toBe(false)
      }

      expect(findProjectForSession(projects, sessionInBStartedFromA)?.name).toBe('hdsp-metadata')
      expect(sessionBelongsToProject(sessionInBStartedFromA, projectA, projects)).toBe(true)
      expect(sessionBelongsToProject(sessionInBStartedFromA, projectB, projects)).toBe(false)
      expect(findProjectForPath(projects, projectB.path, projectA.path)?.name).toBe('hdsp-metadata')

      // Project A still owns its primary folder and its non-colliding extra folder.
      expect(findProjectForSession(projects, sessionInA)?.name).toBe('hdsp-metadata')
      expect(sessionBelongsToProject(sessionInA, projectA, projects)).toBe(true)
      expect(sessionBelongsToProject(sessionInA, projectB, projects)).toBe(false)

      expect(findProjectForSession(projects, sessionInExtraAgent)?.name).toBe('hdsp-metadata')
      expect(sessionBelongsToProject(sessionInExtraAgent, projectA, projects)).toBe(true)
      expect(sessionBelongsToProject(sessionInExtraAgent, projectB, projects)).toBe(false)

      // ownedProjectFolders drops the folder owned by B while projectFoldersList retains workspace access.
      expect(ownedProjectFolders(projectA, projects)).toEqual([
        '/data/dev/code/20230919hdsp/hdsp-metadata',
        '/data/dev/code/20230919hdsp/hdsp-agent',
      ])
      expect(ownedProjectFolders(projectB, projects)).toEqual([
        '/data/dev/code/20230919hdsp/hdsp-ops',
      ])
      expect(projectFoldersList(projectA)).toContain('/data/dev/code/20230919hdsp/hdsp-ops')

      // Path-bound items (tasks, drafts) obey the same primary-path precedence.
      expect(pathBelongsToProject(projectB.path, projectB, projects)).toBe(true)
      expect(pathBelongsToProject(projectB.path, projectA, projects)).toBe(false)
      expect(
        pathBelongsToProject('/data/dev/code/20230919hdsp/hdsp-agent', projectA, projects),
      ).toBe(true)
      expect(
        pathBelongsToProject('/data/dev/code/20230919hdsp/hdsp-agent', projectB, projects),
      ).toBe(false)
    })
  }

  it('handles extra-only folder arrays (projects.json shape without primary path repeated)', () => {
    const rawA: TestProject = {
      name: 'hdsp-metadata',
      path: '/data/hdsp-metadata',
      folders: ['/data/hdsp-agent', '/data/hdsp-ops'],
    }
    const rawB: TestProject = {
      name: 'hdsp-ops',
      path: '/data/hdsp-ops',
    }
    const projects = [rawA, rawB]
    const sessionInB = { projectPath: '/data/hdsp-ops' }
    const sessionInAgent = { projectPath: '/data/hdsp-agent' }

    expect(sessionBelongsToProject(sessionInB, rawB, projects)).toBe(true)
    expect(sessionBelongsToProject(sessionInB, rawA, projects)).toBe(false)
    expect(sessionBelongsToProject(sessionInAgent, rawA, projects)).toBe(true)
    expect(ownedProjectFolders(rawA, projects)).toEqual(['/data/hdsp-metadata', '/data/hdsp-agent'])
  })

  it('deduplicates an extra folder shared by two projects with no primary owner', () => {
    const projA: TestProject = {
      name: 'proj-a',
      path: '/workspace/a',
      folders: ['/workspace/a', '/workspace/shared'],
    }
    const projC: TestProject = {
      name: 'proj-c',
      path: '/workspace/c',
      folders: ['/workspace/c', '/workspace/shared'],
    }
    const projects = [projA, projC]

    // Explicit projectOwner keeps each session in the project that created it.
    const ownedByC = { projectPath: '/workspace/shared', projectOwner: '/workspace/c' }
    const ownedByA = { projectPath: '/workspace/shared', projectOwner: '/workspace/a' }
    const ownerless = { projectPath: '/workspace/shared' }

    expect(findProjectForSession(projects, ownedByC)?.name).toBe('proj-c')
    expect(sessionBelongsToProject(ownedByC, projC, projects)).toBe(true)
    expect(sessionBelongsToProject(ownedByC, projA, projects)).toBe(false)

    expect(findProjectForSession(projects, ownedByA)?.name).toBe('proj-a')
    expect(sessionBelongsToProject(ownedByA, projA, projects)).toBe(true)
    expect(sessionBelongsToProject(ownedByA, projC, projects)).toBe(false)

    // Ownerless sessions and folder-bound items deterministically resolve to the first project only.
    expect(findProjectForSession(projects, ownerless)?.name).toBe('proj-a')
    expect(sessionBelongsToProject(ownerless, projA, projects)).toBe(true)
    expect(sessionBelongsToProject(ownerless, projC, projects)).toBe(false)

    expect(ownedProjectFolders(projA, projects)).toEqual(['/workspace/a', '/workspace/shared'])
    expect(ownedProjectFolders(projC, projects)).toEqual(['/workspace/c'])
  })

  it('preserves historical projectOwner after secondary folder removal unless another project claims it', () => {
    const projA: TestProject = { name: 'proj-a', path: '/workspace/a' }
    const projC: TestProject = {
      name: 'proj-c',
      path: '/workspace/c',
      folders: ['/workspace/c', '/workspace/adopted'],
    }
    const projects = [projA, projC]

    const historicalUnclaimed = { projectPath: '/workspace/removed', projectOwner: '/workspace/a' }
    expect(findProjectForSession(projects, historicalUnclaimed)?.name).toBe('proj-a')
    expect(sessionBelongsToProject(historicalUnclaimed, projA, projects)).toBe(true)
    expect(sessionBelongsToProject(historicalUnclaimed, projC, projects)).toBe(false)

    const adoptedByC = { projectPath: '/workspace/adopted', projectOwner: '/workspace/a' }
    expect(findProjectForSession(projects, adoptedByC)?.name).toBe('proj-c')
    expect(sessionBelongsToProject(adoptedByC, projC, projects)).toBe(true)
    expect(sessionBelongsToProject(adoptedByC, projA, projects)).toBe(false)
  })

  it('keeps archived primary-project sessions owned by the archived project rather than leaking to extra folders', () => {
    const activeA: TestProject = {
      name: 'hdsp-metadata',
      path: '/data/hdsp-metadata',
      folders: ['/data/hdsp-metadata', '/data/hdsp-ops'],
      archivedAt: null,
    }
    const archivedB: TestProject = {
      name: 'hdsp-ops',
      path: '/data/hdsp-ops',
      archivedAt: 1700000000000,
    }
    const projects = [activeA, archivedB]
    const sessionInB = { projectPath: '/data/hdsp-ops' }

    expect(findProjectForSession(projects, sessionInB)?.name).toBe('hdsp-ops')
    expect(sessionBelongsToProject(sessionInB, archivedB, projects)).toBe(true)
    expect(sessionBelongsToProject(sessionInB, activeA, projects)).toBe(false)
  })

  it('isolates primary-path precedence strictly per host', () => {
    const localB: TestProject = { name: 'local-ops', path: '/data/hdsp-ops' }
    const remoteA: TestProject = {
      name: 'remote-meta',
      path: onRemote('/data/hdsp-metadata', REMOTE_HOST_A),
      folders: [
        onRemote('/data/hdsp-metadata', REMOTE_HOST_A),
        onRemote('/data/hdsp-ops', REMOTE_HOST_A),
      ],
    }
    const remoteBOnOtherHost: TestProject = {
      name: 'other-host-ops',
      path: onRemote('/data/hdsp-ops', REMOTE_HOST_B),
    }
    const projects = [localB, remoteA, remoteBOnOtherHost]

    const remoteSession = { projectPath: onRemote('/data/hdsp-ops', REMOTE_HOST_A) }
    const localSession = { projectPath: '/data/hdsp-ops' }
    const otherHostSession = { projectPath: onRemote('/data/hdsp-ops', REMOTE_HOST_B) }

    // Neither localB nor remoteBOnOtherHost shadows remoteA's extra folder on REMOTE_HOST_A.
    expect(findProjectForSession(projects, remoteSession)?.name).toBe('remote-meta')
    expect(sessionBelongsToProject(remoteSession, remoteA, projects)).toBe(true)
    expect(sessionBelongsToProject(remoteSession, localB, projects)).toBe(false)
    expect(sessionBelongsToProject(remoteSession, remoteBOnOtherHost, projects)).toBe(false)
    expect(ownedProjectFolders(remoteA, projects)).toEqual(remoteA.folders)

    expect(findProjectForSession(projects, localSession)?.name).toBe('local-ops')
    expect(findProjectForSession(projects, otherHostSession)?.name).toBe('other-host-ops')
  })

  it('applies Windows case and separator normalization to primary-path precedence', () => {
    const winA: TestProject = {
      name: 'meta',
      path: 'C:\\Dev\\HDSP-Meta',
      folders: ['C:\\Dev\\HDSP-Meta', 'C:\\Dev\\HDSP-Ops\\'],
    }
    const winB: TestProject = {
      name: 'ops',
      path: 'c:/dev/hdsp-ops',
    }
    const projects = [winA, winB]
    const session = { projectPath: 'C:\\dev\\HDSP-OPS' }

    expect(findProjectForSession(projects, session)?.name).toBe('ops')
    expect(sessionBelongsToProject(session, winB, projects)).toBe(true)
    expect(sessionBelongsToProject(session, winA, projects)).toBe(false)
    expect(ownedProjectFolders(winA, projects)).toEqual(['C:\\Dev\\HDSP-Meta'])
  })

  it('never assigns scratch sessions to any project and caches index per projects array', () => {
    const projects = [projectA, projectB]
    const scratchSession = { projectPath: projectB.path, scratch: true }

    expect(findProjectForSession(projects, scratchSession)).toBeUndefined()
    expect(sessionBelongsToProject(scratchSession, projectB, projects)).toBe(false)
    expect(sessionBelongsToProject(scratchSession, projectA, projects)).toBe(false)
    expect(getProjectOwnershipIndex(projects)).toBe(getProjectOwnershipIndex(projects))
  })
})
