import { describe, expect, it } from 'vitest'
import { resolveOfflineBotProject } from './bots'

const studio = {
  name: 'Studio Mac',
  platform: 'darwin' as const,
  projects: [
    { path: '/private/tmp/kbw2/svc', name: 'svc' },
    { path: '/Users/me/web', name: 'Website' },
  ],
  extraFolders: [{ path: '/Users/me/notes', access: 'read' as const }],
}

describe('resolveOfflineBotProject', () => {
  it('resolves a name, a folder basename or a path against the known projects', () => {
    expect(resolveOfflineBotProject('svc', studio)).toEqual({
      ok: true,
      path: '/private/tmp/kbw2/svc',
      name: 'svc',
    })
    expect(resolveOfflineBotProject(' website ', studio)).toMatchObject({ path: '/Users/me/web' })
    expect(resolveOfflineBotProject('web', studio)).toMatchObject({ path: '/Users/me/web' })
    expect(resolveOfflineBotProject('notes', studio)).toEqual({
      ok: true,
      path: '/Users/me/notes',
      name: 'notes',
    })
    expect(resolveOfflineBotProject('/private/tmp/kbw2/svc/', studio)).toMatchObject({
      path: '/private/tmp/kbw2/svc',
    })
  })

  it('passes an absolute path nobody knows as given, for the grant check to decide', () => {
    expect(resolveOfflineBotProject('/srv/other', studio)).toEqual({
      ok: true,
      path: '/srv/other',
      name: 'other',
    })
  })

  it('fails an ambiguous name with every candidate', () => {
    const host = {
      ...studio,
      projects: [
        { path: '/a/svc', name: 'svc' },
        { path: '/b/svc', name: 'svc' },
      ],
    }
    const out = resolveOfflineBotProject('svc', host)
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toContain('/a/svc')
    expect(out.reason).toContain('/b/svc')
  })

  it('counts a project listed twice once', () => {
    const host = {
      ...studio,
      projects: [...studio.projects, { path: '/private/tmp/kbw2/svc/', name: 'svc' }],
    }
    expect(resolveOfflineBotProject('svc', host)).toMatchObject({ ok: true })
  })

  it('fails an unknown name, listing what is known and asking for the path', () => {
    const out = resolveOfflineBotProject('api', studio)
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toContain('Studio Mac')
    expect(out.reason).toContain('svc (/private/tmp/kbw2/svc)')
    expect(out.reason).toContain('full path')
    expect(resolveOfflineBotProject('svc', { ...studio, projects: [], extraFolders: [] })).toEqual(
      expect.objectContaining({ ok: false, reason: expect.stringContaining('(none)') }),
    )
  })

  it('matches Windows paths and names case-insensitively', () => {
    const host = {
      name: 'Win Box',
      platform: 'win32' as const,
      projects: [{ path: 'C:\\Code\\Svc', name: '' }],
    }
    expect(resolveOfflineBotProject('svc', host)).toEqual({
      ok: true,
      path: 'C:\\Code\\Svc',
      name: 'Svc',
    })
    expect(resolveOfflineBotProject('c:/code/svc', host)).toMatchObject({ path: 'C:\\Code\\Svc' })
  })
})
