import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PluginResource } from '@shared/plugins'
import { HostError } from '../errors'
import { ROLE_FILE_BYTES } from './format'
import { RolesService } from './service'

describe('RolesService CRUD & validation', () => {
  let root = ''
  let pluginDir = ''
  let pluginResources: PluginResource[] = []
  let keptSkills: { id: string; name: string; on: boolean }[] = []
  let keptMcp: { id: string; name: string; on: boolean }[] = []

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'kettu-roles-test-'))
    pluginDir = path.join(root, 'plugins')
    pluginResources = []
    keptSkills = []
    keptMcp = []
  })

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true })
  })

  function makeService(): RolesService {
    return new RolesService({
      userDataPath: root,
      plugins: async () => pluginResources,
      kept: () => ({ skills: keptSkills, mcp: keptMcp }),
      log: () => {},
    })
  }

  it('saves, updates in place, renames, lists, and deletes custom user roles atomically', async () => {
    const service = makeService()

    const created = await service.save({
      slug: 'code-reviewer',
      title: 'Code Reviewer',
      description: 'Strict PR reviewer',
      suggests: { agent: 'claude-code', model: 'opus', effort: 'high' },
      needs: { skills: ['review-skill'], mcp: ['github'] },
      body: 'Focus on correctness and edge cases.',
    })

    expect(created).toMatchObject({
      ref: 'code-reviewer',
      slug: 'code-reviewer',
      title: 'Code Reviewer',
      description: 'Strict PR reviewer',
      suggests: { agent: 'claude-code', model: 'opus', effort: 'high' },
      needs: { skills: ['review-skill'], mcp: ['github'] },
      body: 'Focus on correctness and edge cases.',
      origin: { kind: 'user' },
    })

    const filesAfterCreate = await readdir(service.userDir)
    expect(filesAfterCreate).toEqual(['code-reviewer.md'])

    const updated = await service.save({
      slug: 'code-reviewer',
      title: 'Code Reviewer v2',
      description: 'Updated description',
      suggests: { agent: 'codex' },
      body: 'Updated instructions.',
    })
    expect(updated.title).toBe('Code Reviewer v2')
    expect(updated.needs).toEqual({ skills: [], mcp: [] })
    const raw = await readFile(path.join(service.userDir, 'code-reviewer.md'), 'utf8')
    expect(raw).toContain('Updated instructions.')

    // Rename slug via previousSlug
    const renamed = await service.save({
      slug: 'pr-reviewer',
      previousSlug: 'code-reviewer',
      title: 'PR Reviewer',
      body: 'Renamed body.',
    })
    expect(renamed.slug).toBe('pr-reviewer')
    expect(await readdir(service.userDir)).toEqual(['pr-reviewer.md'])

    const editable = await service.listEditable()
    expect(editable).toHaveLength(1)
    expect(editable[0]!.slug).toBe('pr-reviewer')
    expect(editable[0]!.body).toBe('Renamed body.')

    const listed = await service.list()
    expect(listed).toEqual([
      {
        ref: 'pr-reviewer',
        title: 'PR Reviewer',
        description: '',
        suggests: {},
        origin: { kind: 'user' },
      },
    ])

    await service.delete('pr-reviewer')
    expect(await service.listEditable()).toEqual([])
    await expect(service.delete('pr-reviewer')).rejects.toThrow(HostError)
  })

  it('rejects invalid slugs, path traversal, empty body, oversized files, and rename collisions', async () => {
    const service = makeService()

    for (const bad of ['', '../evil', 'a/b', 'a\\b', '.hidden', 'foo..bar', 'a'.repeat(65)]) {
      await expect(service.save({ slug: bad, title: 'Bad', body: 'Hello' })).rejects.toMatchObject({
        code: 'invalid_params',
      })
      await expect(service.delete(bad)).rejects.toMatchObject({ code: 'invalid_params' })
    }

    await expect(
      service.save({ slug: 'empty-body', title: 'Empty', body: '   \n  ' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    await expect(
      service.save({
        slug: 'too-big',
        title: 'Huge',
        body: 'x'.repeat(ROLE_FILE_BYTES + 100),
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    await service.save({ slug: 'alpha', title: 'Alpha', body: 'A' })
    await service.save({ slug: 'beta', title: 'Beta', body: 'B' })

    // Cannot rename alpha onto existing beta
    await expect(
      service.save({ slug: 'beta', previousSlug: 'alpha', title: 'Alpha', body: 'A' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // Cannot rename from missing previousSlug
    await expect(
      service.save({ slug: 'gamma', previousSlug: 'missing', title: 'Gamma', body: 'G' }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('lists plugin roles as read-only and refuses to delete plugin roles', async () => {
    await rm(pluginDir, { recursive: true, force: true })
    const { mkdir } = await import('node:fs/promises')
    await mkdir(pluginDir, { recursive: true })
    const pluginRoleFile = path.join(pluginDir, 'auditor.md')
    await writeFile(
      pluginRoleFile,
      '---\nname: Security Auditor\ndescription: Audits code\nskills: [sec-scan]\n---\nCheck OWASP issues.\n',
      'utf8',
    )
    pluginResources = [
      {
        pluginId: 'plug-1',
        pluginName: 'security-kit',
        plugin: 'Security Kit',
        name: 'auditor',
        description: 'Audits code',
        path: 'roles/auditor.md',
        file: pluginRoleFile,
      },
    ]

    const service = makeService()
    const editable = await service.listEditable()
    expect(editable).toHaveLength(1)
    expect(editable[0]).toMatchObject({
      ref: 'auditor',
      slug: 'auditor',
      title: 'Security Auditor',
      origin: { kind: 'plugin', id: 'plug-1', name: 'security-kit', title: 'Security Kit' },
    })

    // Deleting a plugin role must be rejected with restricted error and keep the plugin file intact.
    await expect(service.delete('auditor')).rejects.toMatchObject({ code: 'restricted' })
    expect(await readFile(pluginRoleFile, 'utf8')).toContain('Check OWASP issues.')

    // Unmet dependency blocks resolve(); enabling it lets resolve() succeed.
    await expect(service.resolve('auditor')).rejects.toMatchObject({ code: 'invalid_params' })
    keptSkills = [{ id: 'sec-scan', name: 'sec-scan', on: true }]
    const resolved = await service.resolve('auditor')
    expect(resolved.instructions).toBe('Check OWASP issues.')
  })
})
