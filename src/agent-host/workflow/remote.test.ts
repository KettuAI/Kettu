import { describe, expect, it } from 'vitest'
import type { HostBridgeTarget } from '@shared/host-dispatch'
import { resolveRemoteProject } from './remote'

function makeTarget(
  projects: HostBridgeTarget['projects'],
  overrides: Partial<HostBridgeTarget> = {},
): HostBridgeTarget {
  return {
    hostId: 'host-mini',
    name: 'mac-mini',
    platform: 'darwin',
    online: true,
    self: false,
    projects,
    agents: [],
    load: null,
    ...overrides,
  }
}

describe('resolveRemoteProject', () => {
  it('blocks with project_unknown instead of falling back to a same-name remote repo when explicit project misses', () => {
    const target = makeTarget([
      { path: '/remote/repo', name: 'repo' },
      { path: '/remote/ios-app', name: 'ios-app' },
    ])

    expect(resolveRemoteProject(target, 'ios-app-typo', '/local/repo')).toEqual({
      blocked: {
        kind: 'project_unknown',
        host: 'mac-mini',
        project: 'ios-app-typo',
      },
    })
  })

  it('blocks with project_unknown instead of returning null when explicit project misses and no same-name repo exists', () => {
    const target = makeTarget([{ path: '/remote/other', name: 'other' }])

    expect(resolveRemoteProject(target, 'missing-repo', '/local/repo')).toEqual({
      blocked: {
        kind: 'project_unknown',
        host: 'mac-mini',
        project: 'missing-repo',
      },
    })
  })

  it('blocks non-absolute relative project paths instead of falling back to local basename', () => {
    const target = makeTarget([{ path: '/remote/repo', name: 'repo' }])

    expect(resolveRemoteProject(target, './repo', '/local/repo')).toEqual({
      blocked: {
        kind: 'project_unknown',
        host: 'mac-mini',
        project: './repo',
      },
    })
    expect(resolveRemoteProject(target, 'apps/ios-app', '/local/repo')).toEqual({
      blocked: {
        kind: 'project_unknown',
        host: 'mac-mini',
        project: 'apps/ios-app',
      },
    })
  })

  it('matches explicit project by exact path, case-insensitive name, or path basename', () => {
    const target = makeTarget([
      { path: '/remote/repo', name: 'repo' },
      { path: '/srv/services/mobile-client', name: 'iOS App' },
      { path: 'C:\\Work\\WinTool\\', name: 'Windows Tool' },
    ])

    expect(resolveRemoteProject(target, '/srv/services/mobile-client', '/local/repo')).toEqual({
      projectPath: '/srv/services/mobile-client',
    })
    expect(resolveRemoteProject(target, '  /srv/services/mobile-client  ', '/local/repo')).toEqual({
      projectPath: '/srv/services/mobile-client',
    })
    expect(resolveRemoteProject(target, 'ios app', '/local/repo')).toEqual({
      projectPath: '/srv/services/mobile-client',
    })
    expect(resolveRemoteProject(target, 'MOBILE-CLIENT', '/local/repo')).toEqual({
      projectPath: '/srv/services/mobile-client',
    })
    expect(resolveRemoteProject(target, 'wintool', '/local/repo')).toEqual({
      projectPath: 'C:\\Work\\WinTool\\',
    })
  })

  it('passes through explicit absolute paths across Unix, home, Windows drive, and UNC forms', () => {
    const target = makeTarget([{ path: '/remote/repo', name: 'repo' }])

    expect(resolveRemoteProject(target, '/srv/unregistered', '/local/repo')).toEqual({
      projectPath: '/srv/unregistered',
    })
    expect(resolveRemoteProject(target, '~/work/unregistered', '/local/repo')).toEqual({
      projectPath: '~/work/unregistered',
    })
    expect(resolveRemoteProject(target, 'D:\\repos\\unregistered', '/local/repo')).toEqual({
      projectPath: 'D:\\repos\\unregistered',
    })
    expect(resolveRemoteProject(target, '\\\\fileserver\\share\\repo', '/local/repo')).toEqual({
      projectPath: '\\\\fileserver\\share\\repo',
    })
  })

  it('falls back to matching local project basename (or null) only when project is omitted or blank', () => {
    const withMatch = makeTarget([{ path: '/remote/repo', name: 'repo' }])
    const withoutMatch = makeTarget([{ path: '/remote/other', name: 'other' }])

    expect(resolveRemoteProject(withMatch, null, '/local/repo')).toEqual({
      projectPath: '/remote/repo',
    })
    expect(resolveRemoteProject(withMatch, '   ', '/local/repo')).toEqual({
      projectPath: '/remote/repo',
    })
    expect(resolveRemoteProject(withoutMatch, null, '/local/repo')).toEqual({
      projectPath: null,
    })
  })
})
