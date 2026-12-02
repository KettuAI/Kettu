// Unit tests for Bot extra authorized folders domain rules: high-risk path blocking across
// macOS/Linux/Windows, normalization & backward compatibility, target filtering, and authorization resolution.

import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BOT_FOLDER_ACCESS,
  checkBotExtraFolderSafety,
  countAuthorizedExtraFolders,
  filterAuthorizedTargets,
  mergeBotHostAuthorization,
  normalizeAuthorizedHosts,
  resolveAuthorizedTarget,
  type BotAuthorizedHost,
  type BotHostTarget,
} from './bots'
import enBots from './locales/en/bots.json'
import zhBots from './locales/zh-CN/bots.json'

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return prefix ? [prefix] : []
  }
  const keys: string[] = []
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v, next))
    } else {
      keys.push(next)
    }
  }
  return keys.sort()
}

describe('checkBotExtraFolderSafety', () => {
  it('allows ordinary user and data directories on macOS, Linux, and Windows', () => {
    expect(checkBotExtraFolderSafety('/Users/alice/Documents', 'darwin')).toEqual({
      ok: true,
      normalizedPath: '/Users/alice/Documents',
    })
    expect(checkBotExtraFolderSafety('/Users/alice/Downloads/reports', 'darwin')).toEqual({
      ok: true,
      normalizedPath: '/Users/alice/Downloads/reports',
    })
    expect(checkBotExtraFolderSafety('/srv/data/logs', 'linux')).toEqual({
      ok: true,
      normalizedPath: '/srv/data/logs',
    })
    expect(checkBotExtraFolderSafety('/opt/company/wiki', 'linux')).toEqual({
      ok: true,
      normalizedPath: '/opt/company/wiki',
    })
    expect(checkBotExtraFolderSafety('/var/folders/ab/cd/T/kettu-tmp', 'darwin')).toEqual({
      ok: true,
      normalizedPath: '/var/folders/ab/cd/T/kettu-tmp',
    })
    expect(checkBotExtraFolderSafety('D:\\Reports\\2026', 'win32')).toEqual({
      ok: true,
      normalizedPath: 'd:\\reports\\2026',
    })
    expect(checkBotExtraFolderSafety('C:\\Users\\Alice\\Documents\\Notes', 'win32')).toEqual({
      ok: true,
      normalizedPath: 'c:\\users\\alice\\documents\\notes',
    })
    expect(checkBotExtraFolderSafety('\\\\nas\\shared\\docs', 'win32')).toEqual({
      ok: true,
      normalizedPath: '\\\\nas\\shared\\docs',
    })
  })

  it('blocks filesystem roots, drive roots, and bare UNC share roots', () => {
    expect(checkBotExtraFolderSafety('/', 'darwin')).toMatchObject({
      ok: false,
      code: 'root_directory',
    })
    expect(checkBotExtraFolderSafety('///', 'linux')).toMatchObject({
      ok: false,
      code: 'root_directory',
    })
    expect(checkBotExtraFolderSafety('C:\\', 'win32')).toMatchObject({
      ok: false,
      code: 'root_directory',
    })
    expect(checkBotExtraFolderSafety('\\\\nas\\shared', 'win32')).toMatchObject({
      ok: false,
      code: 'root_directory',
    })
  })

  it('blocks protected OS and system directories across POSIX and Windows', () => {
    const posixBlocked = [
      '/etc',
      '/etc/ssh',
      '/private/etc/ssl',
      '/System',
      '/System/Library/Frameworks',
      '/bin',
      '/sbin',
      '/usr/bin',
      '/usr/sbin',
      '/root',
      '/var/root',
      '/dev',
      '/proc',
      '/sys',
      '/boot',
      '/Users',
      '/home',
      '/Library',
      '/Library/Keychains',
      '/Library/LaunchDaemons',
    ]
    for (const candidate of posixBlocked) {
      const res = checkBotExtraFolderSafety(candidate, 'darwin')
      expect(res.ok, candidate).toBe(false)
      if (!res.ok) {
        expect(['system_directory', 'secret_directory']).toContain(res.code)
      }
    }

    const winBlocked = [
      'C:\\Windows',
      'C:\\Windows\\System32',
      'C:\\Users',
      'C:\\Program Files',
      'C:\\Program Files (x86)',
      'C:\\ProgramData',
      'D:\\$Recycle.Bin',
    ]
    for (const candidate of winBlocked) {
      const res = checkBotExtraFolderSafety(candidate, 'win32')
      expect(res.ok, candidate).toBe(false)
      if (!res.ok) {
        expect(res.code).toBe('system_directory')
      }
    }
  })

  it('blocks user home directory roots while allowing specific subfolders', () => {
    expect(checkBotExtraFolderSafety('/Users/alice', 'darwin')).toMatchObject({
      ok: false,
      code: 'home_directory',
    })
    expect(checkBotExtraFolderSafety('/home/bob', 'linux')).toMatchObject({
      ok: false,
      code: 'home_directory',
    })
    expect(checkBotExtraFolderSafety('C:\\Users\\Alice', 'win32')).toMatchObject({
      ok: false,
      code: 'home_directory',
    })
    expect(
      checkBotExtraFolderSafety('/custom/home', 'linux', { homeDir: '/custom/home' }),
    ).toMatchObject({
      ok: false,
      code: 'home_directory',
    })
    expect(checkBotExtraFolderSafety('~', 'darwin', { allowHomePrefix: true })).toMatchObject({
      ok: false,
      code: 'home_directory',
    })
    expect(checkBotExtraFolderSafety('~/Documents', 'darwin', { allowHomePrefix: true })).toEqual({
      ok: true,
      normalizedPath: '~/Documents',
    })
  })

  it('blocks secret, credential, cryptographic, and Kettu internal data directories', () => {
    const secretPaths: Array<[string, 'darwin' | 'linux' | 'win32']> = [
      ['/Users/alice/.ssh', 'darwin'],
      ['/Users/alice/.ssh/keys', 'darwin'],
      ['/home/dev/.gnupg', 'linux'],
      ['/home/dev/.aws', 'linux'],
      ['/home/dev/.kube', 'linux'],
      ['/home/dev/.docker', 'linux'],
      ['/home/dev/.azure', 'linux'],
      ['/home/dev/.config/gh', 'linux'],
      ['/home/dev/.config/gcloud', 'linux'],
      ['/home/dev/.local/share/keyrings', 'linux'],
      ['/Users/alice/Library/Keychains', 'darwin'],
      ['/Users/alice/work/.git', 'darwin'],
      ['/Users/alice/work/.env', 'darwin'],
      ['C:\\Users\\Alice\\.ssh', 'win32'],
      ['C:\\Users\\Alice\\AppData\\Roaming\\Microsoft\\Credentials', 'win32'],
      ['C:\\Users\\Alice\\AppData\\Roaming\\Microsoft\\Protect', 'win32'],
    ]
    for (const [candidate, platform] of secretPaths) {
      expect(checkBotExtraFolderSafety(candidate, platform), candidate).toMatchObject({
        ok: false,
        code: 'secret_directory',
      })
    }

    expect(checkBotExtraFolderSafety('~/.ssh', 'linux', { allowHomePrefix: true })).toMatchObject({
      ok: false,
      code: 'secret_directory',
    })

    expect(checkBotExtraFolderSafety('/Users/alice/.kettu', 'darwin')).toMatchObject({
      ok: false,
      code: 'kettu_data_directory',
    })
    expect(
      checkBotExtraFolderSafety('/Users/alice/Library/Application Support/Kettu/bots', 'darwin', {
        userDataPath: '/Users/alice/Library/Application Support/Kettu',
      }),
    ).toMatchObject({
      ok: false,
      code: 'kettu_data_directory',
    })
    expect(
      checkBotExtraFolderSafety('/Users/alice/Library/Application Support', 'darwin', {
        userDataPath: '/Users/alice/Library/Application Support/Kettu',
      }),
    ).toMatchObject({
      ok: false,
      code: 'kettu_data_directory',
    })
  })

  it('rejects empty, relative, or control-character paths', () => {
    expect(checkBotExtraFolderSafety('', 'darwin')).toMatchObject({
      ok: false,
      code: 'invalid_path',
    })
    expect(checkBotExtraFolderSafety('/Users/alice/docs\0bad', 'darwin')).toMatchObject({
      ok: false,
      code: 'invalid_path',
    })
    expect(checkBotExtraFolderSafety('relative/docs', 'darwin')).toMatchObject({
      ok: false,
      code: 'not_absolute',
    })
  })
})

describe('extraFolders normalization, filtering, and target resolution', () => {
  const localHost: BotHostTarget = {
    hostId: null,
    name: 'MacBook Pro',
    platform: 'darwin',
    online: true,
    self: true,
    projects: [{ path: '/Users/alice/repo', name: 'repo' }],
    agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
    load: { cpuPct: null, memPct: null, workingSessions: 0 },
  }

  const remoteHost: BotHostTarget = {
    hostId: 'host-linux',
    name: 'Linux Box',
    platform: 'linux',
    online: true,
    self: false,
    projects: [{ path: '/srv/api', name: 'api' }],
    agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
    load: { cpuPct: null, memPct: null, workingSessions: 0 },
  }

  it('omits extraFolders when empty and preserves them across normalizeAuthorizedHosts and mergeBotHostAuthorization', () => {
    expect(DEFAULT_BOT_FOLDER_ACCESS).toBe('read')
    const plain = normalizeAuthorizedHosts([
      { hostId: null, projectMode: 'all_projects', projects: [], extraFolders: [] },
    ])
    expect(plain).toEqual([{ hostId: null, projectMode: 'all_projects', projects: [] }])
    expect('extraFolders' in plain[0]!).toBe(false)

    const merged = normalizeAuthorizedHosts([
      {
        hostId: null,
        projectMode: 'selected_projects',
        projects: [{ path: '/Users/alice/repo', name: 'repo' }],
        extraFolders: [{ path: '/Users/alice/Docs', name: 'Docs', access: 'read' }],
      },
      {
        hostId: null,
        projectMode: 'all_projects',
        projects: [],
        extraFolders: [
          { path: '/Users/alice/Docs', access: 'write' },
          { path: '/Users/alice/Logs', access: 'read' },
        ],
      },
    ])
    expect(merged).toEqual([
      {
        hostId: null,
        projectMode: 'all_projects',
        projects: [],
        extraFolders: [
          { path: '/Users/alice/Docs', name: 'Docs', access: 'write' },
          { path: '/Users/alice/Logs', access: 'read' },
        ],
      },
    ])
    expect(countAuthorizedExtraFolders(merged)).toBe(2)

    const afterGrant = mergeBotHostAuthorization(merged, {
      hostId: null,
      hostName: 'MacBook Pro',
      platform: 'darwin',
      projectMode: 'all_projects',
      projects: [],
    })
    expect(afterGrant[0]?.extraFolders).toHaveLength(2)
  })

  it('keeps hosts that authorize only extra folders and resolves source and access accurately', () => {
    const hosts: BotAuthorizedHost[] = [
      {
        hostId: null,
        projectMode: 'selected_projects',
        projects: [],
        extraFolders: [{ path: '/Users/alice/Docs', name: 'Docs', access: 'read' }],
      },
      {
        hostId: 'host-linux',
        projectMode: 'all_projects',
        projects: [],
        extraFolders: [
          { path: '/srv/shared/notes', name: 'notes', access: 'write' },
          { path: '/etc', access: 'read' },
        ],
      },
    ]

    const filtered = filterAuthorizedTargets({ authorizedHosts: hosts }, [localHost, remoteHost])
    expect(filtered).toHaveLength(2)
    expect(filtered[0]?.projects).toEqual([])
    expect(filtered[0]?.extraFolders).toEqual([
      { path: '/Users/alice/Docs', name: 'Docs', access: 'read' },
    ])
    // Unsafe /etc entry is stripped defensively even if present in raw config.
    expect(filtered[1]?.extraFolders).toEqual([
      { path: '/srv/shared/notes', name: 'notes', access: 'write' },
    ])

    const readVerdict = resolveAuthorizedTarget(
      { authorizedHosts: hosts },
      null,
      '/Users/alice/Docs',
      [localHost, remoteHost],
    )
    expect(readVerdict).toMatchObject({
      ok: true,
      source: 'extra_folder',
      folderAccess: 'read',
      project: { path: '/Users/alice/Docs', name: 'Docs' },
    })

    const writeVerdict = resolveAuthorizedTarget(
      { authorizedHosts: hosts },
      'host-linux',
      '/srv/shared/notes',
      [localHost, remoteHost],
    )
    expect(writeVerdict).toMatchObject({
      ok: true,
      source: 'extra_folder',
      folderAccess: 'write',
      project: { path: '/srv/shared/notes', name: 'notes' },
    })

    const dangerVerdict = resolveAuthorizedTarget(
      { authorizedHosts: hosts },
      'host-linux',
      '/etc',
      [localHost, remoteHost],
    )
    expect(dangerVerdict).toMatchObject({ ok: false, code: 'dangerous_path' })

    const projectVerdict = resolveAuthorizedTarget(
      { authorizedHosts: hosts },
      'host-linux',
      '/srv/api',
      [localHost, remoteHost],
    )
    expect(projectVerdict).toMatchObject({
      ok: true,
      source: 'project',
      project: { path: '/srv/api', name: 'api' },
    })
  })
})

describe('bots locale parity', () => {
  it('keeps en and zh-CN bots.json keys strictly aligned', () => {
    expect(collectLeafKeys(zhBots)).toEqual(collectLeafKeys(enBots))
  })
})
