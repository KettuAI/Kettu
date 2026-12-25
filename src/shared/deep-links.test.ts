import { describe, expect, it } from 'vitest'
import {
  NAVIGATION_DEEP_LINK_MAX_CHARS,
  normalizeNavigationProjectPath,
  parseNavigationDeepLink,
  pickProjectNavigationSession,
  resolveExistingSessionTarget,
  resolveRegisteredProjectTarget,
} from './deep-links'

const hostHelpers = {
  hostOfPath: (qualified: string) => {
    const match = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/.exec(qualified)
    return match ? match[1]! : null
  },
  rawPath: (qualified: string) => {
    const match = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/.exec(qualified)
    return match ? match[2]! : qualified
  },
}

const REMOTE_HOST = '0123456789abcdef0123456789abcdef'

describe('parseNavigationDeepLink', () => {
  it('parses valid session navigation links with optional host', () => {
    expect(parseNavigationDeepLink('kettu://session/sess-123')).toEqual({
      ok: true,
      target: { kind: 'session', sessionId: 'sess-123' },
    })
    expect(parseNavigationDeepLink(`KETTU://SESSION/sess_abc-1?host=${REMOTE_HOST}`)).toEqual({
      ok: true,
      target: { kind: 'session', sessionId: 'sess_abc-1', hostId: REMOTE_HOST },
    })
    expect(parseNavigationDeepLink(`kettu://session/${REMOTE_HOST}/sess_abc-1`)).toEqual({
      ok: true,
      target: { kind: 'session', sessionId: 'sess_abc-1', hostId: REMOTE_HOST },
    })
  })

  it('parses valid project navigation links by path, id, name, or path segment', () => {
    expect(parseNavigationDeepLink('kettu://project?path=%2FUsers%2Fdev%2Fkettu')).toEqual({
      ok: true,
      target: { kind: 'project', path: '/Users/dev/kettu' },
    })
    expect(
      parseNavigationDeepLink(`kettu://project?path=C%3A%5Ccode%5Capp&host=${REMOTE_HOST}`),
    ).toEqual({
      ok: true,
      target: { kind: 'project', path: 'C:\\code\\app', hostId: REMOTE_HOST },
    })
    expect(parseNavigationDeepLink('kettu://project?id=my-app')).toEqual({
      ok: true,
      target: { kind: 'project', id: 'my-app' },
    })
    expect(parseNavigationDeepLink('kettu://project?name=Kettu')).toEqual({
      ok: true,
      target: { kind: 'project', id: 'Kettu' },
    })
    expect(parseNavigationDeepLink('kettu://project/Kettu')).toEqual({
      ok: true,
      target: { kind: 'project', id: 'Kettu' },
    })
  })

  it('rejects mutating parameters, prompt injection, traversal paths, credentials, and malformed URLs', () => {
    const rejected: Array<[string, string]> = [
      ['kettu://session/sess-1?prompt=rm+-rf', 'invalid_params'],
      ['kettu://session/sess-1?text=evil', 'invalid_params'],
      ['kettu://session/sess-1#prompt=evil', 'invalid_params'],
      ['kettu://session/', 'missing_target'],
      ['kettu://session/a/b/c', 'invalid_target'],
      ['kettu://session/a//b', 'invalid_target'],
      ['kettu://session/../b', 'invalid_target'],
      ['kettu://session/a%2Fb/c', 'invalid_target'],
      ['kettu://session/a%00/b', 'invalid_target'],
      [`kettu://session/${'h'.repeat(129)}/b`, 'invalid_target'],
      ['kettu://session/a/b?host=a', 'invalid_params'],
      ['kettu://session/a/b?prompt=evil', 'invalid_params'],
      ['kettu://session/..', 'invalid_target'],
      ['kettu://session/valid/../other', 'invalid_target'],
      ['kettu://session/sess%2F1', 'invalid_target'],
      ['kettu://session/sess-1?host=', 'invalid_params'],
      ['kettu://session/sess-1?host=../evil', 'invalid_params'],
      ['kettu://user:pass@session/sess-1', 'invalid_url'],
      ['kettu://session:8080/sess-1', 'invalid_url'],
      ['kettu://project', 'missing_target'],
      ['kettu://project?path=relative/dir', 'invalid_target'],
      ['kettu://project?path=/Users/dev/../../etc/passwd', 'invalid_target'],
      ['kettu://project?path=/repo&prompt=run', 'invalid_params'],
      ['kettu://project?path=/repo&register=true', 'invalid_params'],
      ['kettu://project?path=/repo&id=dup', 'invalid_params'],
      ['kettu://project/seg?path=/repo', 'invalid_params'],
      ['kettu://project/..', 'invalid_target'],
      ['kettu://project?path=%2Frepo%00evil', 'invalid_target'],
      [`kettu://session/${'a'.repeat(NAVIGATION_DEEP_LINK_MAX_CHARS)}`, 'too_long'],
    ]
    for (const [url, reason] of rejected) {
      expect(parseNavigationDeepLink(url), url).toEqual({ ok: false, reason })
    }
  })

  it('parses valid artifact and request navigation links', () => {
    const artifactId = 'art_01M8YG41KWYR99RSENN8EMKZHW'
    expect(parseNavigationDeepLink(`kettu://artifact/${artifactId}`)).toEqual({
      ok: true,
      target: { kind: 'artifact', artifactId, place: null },
    })
    expect(parseNavigationDeepLink(`KETTU://ARTIFACT/${artifactId}/section/plan`)).toEqual({
      ok: true,
      target: {
        kind: 'artifact',
        artifactId,
        place: { kind: 'section', slug: 'plan' },
      },
    })
    expect(parseNavigationDeepLink(`kettu://artifact/${artifactId}/range/Sheet%201/A1:B2`)).toEqual(
      {
        ok: true,
        target: {
          kind: 'artifact',
          artifactId,
          place: { kind: 'range', sheet: 'Sheet 1', range: 'A1:B2' },
        },
      },
    )
    expect(parseNavigationDeepLink(`kettu://artifact/${artifactId}/file/pages/about.html`)).toEqual(
      {
        ok: true,
        target: {
          kind: 'artifact',
          artifactId,
          place: { kind: 'file', path: 'pages/about.html' },
        },
      },
    )
    expect(parseNavigationDeepLink('kettu://request/req-0123456789ab')).toEqual({
      ok: true,
      target: { kind: 'request', requestId: 'req-0123456789ab' },
    })
    expect(parseNavigationDeepLink(`KETTU://REQUEST/req-0123456789ab?host=${REMOTE_HOST}`)).toEqual(
      {
        ok: true,
        target: { kind: 'request', requestId: 'req-0123456789ab', hostId: REMOTE_HOST },
      },
    )
    expect(parseNavigationDeepLink(`kettu://request/${REMOTE_HOST}/req-0123456789ab`)).toEqual({
      ok: true,
      target: { kind: 'request', requestId: 'req-0123456789ab', hostId: REMOTE_HOST },
    })
  })

  it('rejects malformed or parameterized artifact and request deep links', () => {
    const artifactId = 'art_01M8YG41KWYR99RSENN8EMKZHW'
    const rejected: Array<[string, string]> = [
      ['kettu://artifact/', 'missing_target'],
      ['kettu://artifact/art_123', 'invalid_target'],
      ['kettu://artifact/not-an-id', 'invalid_target'],
      [`kettu://artifact/${artifactId}?delete=1`, 'invalid_params'],
      [`kettu://artifact/${artifactId}?host=local`, 'invalid_params'],
      [`kettu://artifact/${artifactId}#action`, 'invalid_params'],
      [`kettu://artifact/${artifactId}/file/../secret.html`, 'invalid_target'],
      [`kettu://artifact/${artifactId}/file/app.js`, 'invalid_target'],
      [`kettu://artifact/${artifactId}/range/Sheet%00Name/A1`, 'invalid_target'],
      [`kettu://artifact/${artifactId}/unknown/foo`, 'invalid_target'],
      [`kettu://user:pass@artifact/${artifactId}`, 'invalid_url'],
      ['kettu://request/', 'missing_target'],
      ['kettu://request/req-short', 'invalid_target'],
      ['kettu://request/REQ-0123456789AB', 'invalid_target'],
      ['kettu://request/sess-1', 'invalid_target'],
      ['kettu://request/req-0123456789ab?action=approve', 'invalid_params'],
      ['kettu://request/req-0123456789ab#approve', 'invalid_params'],
      [`kettu://request/${REMOTE_HOST}/req-0123456789ab?host=${REMOTE_HOST}`, 'invalid_params'],
      ['kettu://request/../req-0123456789ab', 'invalid_target'],
      ['kettu://request/a/b/req-0123456789ab', 'invalid_target'],
      ['kettu://request:8080/req-0123456789ab', 'invalid_url'],
    ]
    for (const [url, reason] of rejected) {
      expect(parseNavigationDeepLink(url), url).toEqual({ ok: false, reason })
    }
  })

  it('returns not_navigation_link for non-navigation schemes or hosts', () => {
    expect(parseNavigationDeepLink('kettu://provider/import?preset=deepseek')).toEqual({
      ok: false,
      reason: 'not_navigation_link',
    })
    expect(parseNavigationDeepLink('kettu://unknown/foo')).toEqual({
      ok: false,
      reason: 'not_navigation_link',
    })
    expect(parseNavigationDeepLink('https://example.com/session/1')).toEqual({
      ok: false,
      reason: 'not_navigation_link',
    })
  })
})

describe('read-only registered project and existing session resolvers', () => {
  const projects = [
    {
      path: '/Users/dev/kettu',
      name: 'Kettu',
      folders: ['/Users/dev/kettu', '/Users/dev/kettu-extra'],
      archivedAt: null,
    },
    { path: '/Users/dev/archived-repo', name: 'OldRepo', folders: undefined, archivedAt: 1000 },
    {
      path: `kettu-host:${REMOTE_HOST}:/srv/app`,
      name: 'RemoteApp',
      folders: undefined,
      archivedAt: null,
    },
    { path: '/Users/dev/a/dup', name: 'Dup', folders: undefined, archivedAt: null },
    { path: '/Users/dev/b/dup', name: 'Dup', folders: undefined, archivedAt: null },
  ]

  it('matches only already-registered active projects within the target host scope', () => {
    expect(normalizeNavigationProjectPath('/Users/dev/kettu/')).toBe('/Users/dev/kettu')
    expect(normalizeNavigationProjectPath('C:\\Code\\App\\')).toBe('c:/code/app')

    expect(
      resolveRegisteredProjectTarget(projects, { path: '/Users/dev/kettu/' }, hostHelpers),
    ).toEqual({ ok: true, project: projects[0] })

    expect(
      resolveRegisteredProjectTarget(projects, { path: '/Users/dev/kettu-extra' }, hostHelpers),
    ).toEqual({ ok: true, project: projects[0] })

    expect(
      resolveRegisteredProjectTarget(
        projects,
        { path: '/srv/app', hostId: REMOTE_HOST },
        hostHelpers,
      ),
    ).toEqual({ ok: true, project: projects[2] })

    expect(resolveRegisteredProjectTarget(projects, { id: 'kettu' }, hostHelpers)).toEqual({
      ok: true,
      project: projects[0],
    })

    // Unregistered directory is rejected (never registered)
    expect(
      resolveRegisteredProjectTarget(projects, { path: '/etc/unregistered' }, hostHelpers),
    ).toEqual({ ok: false, reason: 'not_found' })

    // Archived project is rejected without unarchiving
    expect(
      resolveRegisteredProjectTarget(projects, { path: '/Users/dev/archived-repo' }, hostHelpers),
    ).toEqual({ ok: false, reason: 'archived' })

    // Ambiguous name is rejected cleanly
    expect(resolveRegisteredProjectTarget(projects, { id: 'Dup' }, hostHelpers)).toEqual({
      ok: false,
      reason: 'ambiguous',
    })
  })

  it('picks only the newest active non-archived non-subagent project session', () => {
    const sessions = [
      {
        id: 's-old',
        projectPath: '/Users/dev/kettu',
        archivedAt: null,
        origin: 'user' as const,
        updatedAt: 100,
        scratch: false,
      },
      {
        id: 's-archived',
        projectPath: '/Users/dev/kettu',
        archivedAt: 500,
        origin: 'user' as const,
        updatedAt: 999,
        scratch: false,
      },
      {
        id: 's-sub',
        projectPath: '/Users/dev/kettu',
        archivedAt: null,
        origin: 'subagent' as const,
        updatedAt: 950,
        scratch: false,
      },
      {
        id: 's-bot',
        projectPath: '/Users/dev/kettu',
        archivedAt: null,
        origin: 'bot_main' as const,
        updatedAt: 980,
        scratch: false,
      },
      {
        id: 's-new',
        projectPath: '/Users/dev/kettu-extra',
        projectOwner: '/Users/dev/kettu',
        archivedAt: null,
        origin: 'user' as const,
        updatedAt: 300,
        scratch: false,
      },
    ]
    expect(pickProjectNavigationSession(sessions, projects[0]!)?.id).toBe('s-new')
    expect(pickProjectNavigationSession(sessions, projects[2]!)).toBeNull()
  })

  it('resolves existing sessions strictly honoring optional host scope', () => {
    const byId = {
      'local-1': { id: 'local-1', projectPath: '/Users/dev/kettu' },
      'remote-1': { id: 'remote-1', projectPath: `kettu-host:${REMOTE_HOST}:/srv/app` },
    }
    const hostOf = (s: { projectPath: string }) => hostHelpers.hostOfPath(s.projectPath)

    expect(resolveExistingSessionTarget(byId, { sessionId: 'local-1' }, hostOf)?.id).toBe('local-1')
    expect(
      resolveExistingSessionTarget(byId, { sessionId: 'local-1', hostId: REMOTE_HOST }, hostOf),
    ).toBeNull()
    expect(
      resolveExistingSessionTarget(byId, { sessionId: 'remote-1', hostId: REMOTE_HOST }, hostOf)
        ?.id,
    ).toBe('remote-1')
    expect(resolveExistingSessionTarget(byId, { sessionId: 'missing' }, hostOf)).toBeNull()
  })

  it('prefers primary-path project over an earlier project extra folder for id targets and session picking (#8361)', () => {
    const projectA = {
      path: '/data/hdsp-metadata',
      name: 'hdsp-metadata',
      folders: ['/data/hdsp-metadata', '/data/hdsp-agent', '/data/hdsp-ops'],
      archivedAt: null,
    }
    const projectB = {
      path: '/data/hdsp-ops',
      name: 'hdsp-ops',
      archivedAt: null,
    }
    const projects = [projectA, projectB]

    expect(resolveRegisteredProjectTarget(projects, { id: '/data/hdsp-ops' }, hostHelpers)).toEqual(
      {
        ok: true,
        project: projectB,
      },
    )

    const sessions = [
      {
        id: 's-b-newer',
        projectPath: '/data/hdsp-ops',
        archivedAt: null,
        origin: 'user' as const,
        updatedAt: 500,
        scratch: false,
      },
      {
        id: 's-a-extra',
        projectPath: '/data/hdsp-agent',
        projectOwner: '/data/hdsp-metadata',
        archivedAt: null,
        origin: 'user' as const,
        updatedAt: 200,
        scratch: false,
      },
    ]

    expect(pickProjectNavigationSession(sessions, projectA, projects)?.id).toBe('s-a-extra')
    expect(pickProjectNavigationSession(sessions, projectB, projects)?.id).toBe('s-b-newer')
  })

  it('resolves host-scoped session keys strictly by hostId and rejects ambiguous unscoped matches', () => {
    const HOST_B = 'fedcba9876543210fedcba9876543210'
    const shared = 'same-session-uuid'
    const byId = {
      [`kettu-host:${REMOTE_HOST}:${shared}`]: {
        id: `kettu-host:${REMOTE_HOST}:${shared}`,
        projectPath: `kettu-host:${REMOTE_HOST}:/srv/a`,
      },
      [`kettu-host:${HOST_B}:${shared}`]: {
        id: `kettu-host:${HOST_B}:${shared}`,
        projectPath: `kettu-host:${HOST_B}:/srv/b`,
      },
    }
    const hostOf = (s: { projectPath: string }) => hostHelpers.hostOfPath(s.projectPath)

    expect(
      resolveExistingSessionTarget(byId, { sessionId: shared, hostId: REMOTE_HOST }, hostOf)?.id,
    ).toBe(`kettu-host:${REMOTE_HOST}:${shared}`)
    expect(
      resolveExistingSessionTarget(byId, { sessionId: shared, hostId: HOST_B }, hostOf)?.id,
    ).toBe(`kettu-host:${HOST_B}:${shared}`)
    expect(
      resolveExistingSessionTarget(byId, { sessionId: shared, hostId: 'self' }, hostOf),
    ).toBeNull()
    // Without hostId, two remote hosts sharing the same raw sessionId are ambiguous -> never guess.
    expect(resolveExistingSessionTarget(byId, { sessionId: shared }, hostOf)).toBeNull()
  })
})
