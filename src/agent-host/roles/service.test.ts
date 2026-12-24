import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PluginResource } from '@shared/plugins'
import {
  ROLE_DESCRIPTION_CHARS,
  ROLE_SUGGESTION_CHARS,
  ROLE_TITLE_CHARS,
  buildRolePreviewMarkdown,
  countRoleChars,
  roleCopyDraft,
  roleMarkdownBytes,
  roleSaveParams,
} from '@shared/role-editor-draft'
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

  function makeService(changed?: () => void): RolesService {
    return new RolesService({
      ...(changed ? { changed } : {}),
      userDataPath: root,
      plugins: async () => pluginResources,
      kept: () => ({ skills: keptSkills, mcp: keptMcp }),
      log: () => {},
    })
  }

  it('says that the roles changed once one is saved or deleted, and not when that failed', async () => {
    let told = 0
    const service = makeService(() => told++)
    const role = { slug: 'writer', title: 'Writer', body: 'Write.' }
    await service.save(role)
    expect(told).toBe(1)
    await expect(service.save(role)).rejects.toThrow()
    await expect(service.delete('nobody')).rejects.toThrow()
    expect(told).toBe(1)
    await service.save({ ...role, slug: 'author', previousSlug: 'writer' })
    expect(told).toBe(2)
    await service.delete('author')
    expect(told).toBe(3)
  })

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
      previousSlug: 'code-reviewer',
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

  it('refuses to overwrite existing role files on create, including case-variant and unreadable files (#7130)', async () => {
    const service = makeService()
    await mkdir(service.userDir, { recursive: true })

    // 1. Existing uppercase-cased valid role file: creating lowercase slug must fail and preserve original.
    const reviewFile = path.join(service.userDir, 'Review.md')
    await writeFile(reviewFile, '---\nname: Review\n---\n\nORIGINAL\n', 'utf8')

    await expect(
      service.save({ slug: 'review', title: 'Review', body: 'NEW' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(await readFile(reviewFile, 'utf8')).toContain('ORIGINAL')

    // Claiming in-place edit on a mismatched case slug must also refuse to clobber Review.md.
    await expect(
      service.save({ slug: 'review', previousSlug: 'review', title: 'Review', body: 'NEW' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(await readFile(reviewFile, 'utf8')).toContain('ORIGINAL')

    // Editing Review.md in place with its exact slug still succeeds.
    const edited = await service.save({
      slug: 'Review',
      previousSlug: 'Review',
      title: 'Review',
      body: 'UPDATED',
    })
    expect(edited.slug).toBe('Review')
    expect(edited.body).toBe('UPDATED')

    // Case-only rename Review -> review updates casing and content without losing the file.
    const caseRenamed = await service.save({
      slug: 'review',
      previousSlug: 'Review',
      title: 'Review',
      body: 'RENAMED_CASE',
    })
    expect(caseRenamed.slug).toBe('review')
    expect(await readdir(service.userDir)).toEqual(['review.md'])
    expect(await readFile(path.join(service.userDir, 'review.md'), 'utf8')).toContain(
      'RENAMED_CASE',
    )

    // 2. Oversized existing file (> 32 KiB, skipped by listEditable) must be protected on create.
    const oversizedPath = path.join(service.userDir, 'oversized.md')
    const oversizedContent = 'a'.repeat(ROLE_FILE_BYTES + 1)
    await writeFile(oversizedPath, oversizedContent, 'utf8')
    expect((await service.listEditable()).map((r) => r.slug)).not.toContain('oversized')
    expect(await service.listOccupiedUserSlugs()).toContain('oversized')

    await expect(
      service.save({ slug: 'oversized', title: 'Oversized', body: 'NEW' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(await readFile(oversizedPath, 'utf8')).toBe(oversizedContent)

    // 3. Invalid-YAML existing file (skipped by listEditable) must be protected on create.
    const invalidYamlPath = path.join(service.userDir, 'broken.md')
    const invalidYamlContent = '---\nname: [test]\n---\n\nKEEP_ME\n'
    await writeFile(invalidYamlPath, invalidYamlContent, 'utf8')
    expect((await service.listEditable()).map((r) => r.slug)).not.toContain('broken')
    expect(await service.listOccupiedUserSlugs()).toContain('broken')

    await expect(
      service.save({ slug: 'broken', title: 'Broken', body: 'NEW' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(await readFile(invalidYamlPath, 'utf8')).toBe(invalidYamlContent)

    // 4. Renaming onto a case-variant existing file must fail and keep both files untouched.
    await service.save({ slug: 'alpha', title: 'Alpha', body: 'ALPHA_BODY' })
    await expect(
      service.save({ slug: 'REVIEW', previousSlug: 'alpha', title: 'Alpha', body: 'ALPHA_BODY' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(await readFile(path.join(service.userDir, 'alpha.md'), 'utf8')).toContain('ALPHA_BODY')
    expect(await readFile(path.join(service.userDir, 'review.md'), 'utf8')).toContain(
      'RENAMED_CASE',
    )

    // 5. Concurrent creates for the same slug only let one writer succeed.
    const raceResults = await Promise.allSettled([
      service.save({ slug: 'race-role', title: 'Race 1', body: 'ONE' }),
      service.save({ slug: 'race-role', title: 'Race 2', body: 'TWO' }),
    ])
    const fulfilled = raceResults.filter((r) => r.status === 'fulfilled')
    const rejected = raceResults.filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
  })

  it('rejects overlong role metadata instead of silently truncating and preserves surrogate pairs (#7133)', async () => {
    const service = makeService()

    const maxTitle = 'a'.repeat(ROLE_TITLE_CHARS)
    const savedMax = await service.save({ slug: 'title-100', title: maxTitle, body: 'BODY' })
    expect(savedMax.title).toBe(maxTitle)

    await expect(
      service.save({ slug: 'title-101', title: 'a'.repeat(ROLE_TITLE_CHARS + 1), body: 'BODY' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(
      service.save({ slug: 'title-120', title: 'a'.repeat(120), body: 'BODY' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // 99 ASCII chars + 1 emoji = 100 Unicode code points (101 UTF-16 code units): must save intact.
    const emojiTitle = `${'a'.repeat(ROLE_TITLE_CHARS - 1)}😀`
    const savedEmoji = await service.save({ slug: 'title-emoji', title: emojiTitle, body: 'BODY' })
    expect(savedEmoji.title).toBe(emojiTitle)
    expect(savedEmoji.title.isWellFormed()).toBe(true)
    const reloaded = (await service.listEditable()).find((r) => r.slug === 'title-emoji')
    expect(reloaded?.title).toBe(emojiTitle)

    // 100 ASCII chars + 1 emoji = 101 code points: must be rejected.
    await expect(
      service.save({
        slug: 'title-emoji-over',
        title: `${'a'.repeat(ROLE_TITLE_CHARS)}😀`,
        body: 'BODY',
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // Description and suggestion fields also reject over-limit inputs rather than silently truncating.
    await expect(
      service.save({
        slug: 'desc-over',
        title: 'Desc',
        description: 'd'.repeat(ROLE_DESCRIPTION_CHARS + 1),
        body: 'BODY',
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(
      service.save({
        slug: 'model-over',
        title: 'Model',
        suggests: { model: 'm'.repeat(ROLE_SUGGESTION_CHARS + 1) },
        body: 'BODY',
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // Rejected creates must not leave files behind.
    expect(await readdir(service.userDir)).toEqual(['title-100.md', 'title-emoji.md'])
  })

  it('matches editor preview YAML byte length with persisted files around the 32 KiB limit (#7134)', async () => {
    const service = makeService()

    const hashBodyOver = 'x'.repeat(32742)
    const hashPreviewOver = buildRolePreviewMarkdown({
      title: 'Review #1',
      description: '',
      agent: '',
      model: '',
      effort: '',
      skills: [],
      mcp: [],
      instructions: hashBodyOver,
    })
    expect(roleMarkdownBytes(hashPreviewOver)).toBe(32770)
    await expect(
      service.save({ slug: 'review-hash-over', title: 'Review #1', body: hashBodyOver }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    const hashBodyExact = 'x'.repeat(32740)
    const hashPreviewExact = buildRolePreviewMarkdown({
      title: 'Review #1',
      description: '',
      agent: '',
      model: '',
      effort: '',
      skills: [],
      mcp: [],
      instructions: hashBodyExact,
    })
    expect(roleMarkdownBytes(hashPreviewExact)).toBe(ROLE_FILE_BYTES)
    await service.save({ slug: 'review-hash-exact', title: 'Review #1', body: hashBodyExact })
    const hashDisk = await readFile(path.join(service.userDir, 'review-hash-exact.md'), 'utf8')
    expect(hashDisk).toBe(hashPreviewExact)
    expect(Buffer.byteLength(hashDisk, 'utf8')).toBe(ROLE_FILE_BYTES)

    const colonBody = 'x'.repeat(32742)
    const colonPreview = buildRolePreviewMarkdown({
      title: 'Review:1',
      description: '',
      agent: '',
      model: '',
      effort: '',
      skills: [],
      mcp: [],
      instructions: colonBody,
    })
    expect(roleMarkdownBytes(colonPreview)).toBe(32767)
    await service.save({ slug: 'review-colon', title: 'Review:1', body: colonBody })
    const colonDisk = await readFile(path.join(service.userDir, 'review-colon.md'), 'utf8')
    expect(colonDisk).toBe(colonPreview)
    expect(Buffer.byteLength(colonDisk, 'utf8')).toBe(32767)
  })

  describe('copies of a role (#8707)', () => {
    const copyName = (name: string, n: number): string =>
      n === 1 ? `${name} (Copy)` : `${name} (Copy ${n})`

    async function draftOf(service: RolesService, ref: string) {
      const roles = await service.listEditable()
      const role = roles.find((entry) => entry.ref === ref)!
      return roleCopyDraft(role, roles, await service.listOccupiedUserSlugs(), copyName)
    }

    const CONFIG = {
      description: 'Strict PR reviewer',
      suggests: { agent: 'gone-agent', model: 'gone-model', effort: 'high' },
      needs: { skills: ['review-skill', 'gone-skill'], mcp: ['github', 'gone-server'] },
      body: '# Review\n\nFocus on edge cases.',
    }

    it('takes every setting along, creates nothing before saving and leaves the original alone', async () => {
      const service = makeService()
      await service.save({ slug: 'reviewer', title: 'Reviewer', ...CONFIG })
      const file = path.join(service.userDir, 'reviewer.md')
      const original = await readFile(file, 'utf8')

      const draft = await draftOf(service, 'reviewer')
      expect(draft).toMatchObject({ title: 'Reviewer (Copy)', slug: 'reviewer-copy' })
      expect(await readdir(service.userDir)).toEqual(['reviewer.md'])

      const {
        ref,
        slug,
        title,
        origin,
        file: copyFile,
        ...copied
      } = await service.save(roleSaveParams(draft, null))
      expect({ ref, slug, title, origin, copyFile }).toEqual({
        ref: 'reviewer-copy',
        slug: 'reviewer-copy',
        title: 'Reviewer (Copy)',
        origin: { kind: 'user' },
        copyFile: path.join(service.userDir, 'reviewer-copy.md'),
      })
      expect(copied).toEqual(CONFIG)

      await service.save({ slug, previousSlug: slug, title, body: 'Changed in the copy.' })
      expect(await readFile(file, 'utf8')).toBe(original)
      // Needs that are not installed do not stop the copy; starting it names them as before.
      await expect(service.resolve('reviewer')).rejects.toThrow('gone-skill')
    })

    it("copies a plugin's role into one of the user's own that outlives the plugin", async () => {
      const service = makeService()
      await mkdir(pluginDir, { recursive: true })
      const file = path.join(pluginDir, 'auditor.md')
      await writeFile(file, '---\nname: Auditor\nskills: [audit]\n---\nAudit it.\n')
      pluginResources = [
        {
          plugin: 'Security Kit',
          pluginId: 'kit-1',
          pluginName: 'security-kit',
          name: 'auditor',
          description: '',
          path: 'roles/auditor.md',
          file,
        },
      ]

      await service.save(roleSaveParams(await draftOf(service, 'auditor'), null))
      // The plugin's role is still what its plain name starts.
      expect(await service.get('auditor')).toMatchObject({ origin: { kind: 'plugin' } })

      pluginResources = []
      expect(await service.listEditable()).toMatchObject([
        {
          slug: 'auditor-copy',
          title: 'Auditor (Copy)',
          needs: { skills: ['audit'], mcp: [] },
          body: 'Audit it.',
          origin: { kind: 'user' },
        },
      ])
    })

    it('numbers a copy whose name or file is taken and keeps it within the limits', async () => {
      const service = makeService()
      await service.save({ slug: 'reviewer', title: 'Reviewer', body: 'BODY' })
      await service.save(roleSaveParams(await draftOf(service, 'reviewer'), null))
      // An unreadable file is no role, but its name is taken all the same.
      await writeFile(path.join(service.userDir, 'Reviewer-copy-2.md'), '---\nname: [\n---\n')
      expect(await draftOf(service, 'reviewer')).toMatchObject({
        title: 'Reviewer (Copy 2)',
        slug: 'reviewer-copy-3',
      })

      const slug = 'r'.repeat(64)
      await service.save({ slug, title: 'T'.repeat(ROLE_TITLE_CHARS), body: 'BODY' })
      for (let i = 0; i < 2; i += 1) {
        const long = await draftOf(service, slug)
        expect(countRoleChars(long.title)).toBe(ROLE_TITLE_CHARS)
        expect(long.slug).toHaveLength(64)
        await service.save(roleSaveParams(long, null))
      }
    })
  })
})
