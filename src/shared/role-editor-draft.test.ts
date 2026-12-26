import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ROLE_SLUG,
  ROLE_DESCRIPTION_CHARS,
  ROLE_FILE_BYTES,
  ROLE_SLUG_CHARS,
  ROLE_TITLE_CHARS,
  autoRoleSlug,
  buildRolePreviewMarkdown,
  hasRoleSlugConflict,
  isRoleDraftDirty,
  parseRoleListInput,
  roleMarkdownBytes,
  roleSlugError,
  sliceRoleChars,
  slugifyRoleTitle,
  uniqueRoleSlug,
  validRoleSlug,
  validateRoleDraft,
  type RoleDraftFields,
} from './role-editor-draft'

const BASE: RoleDraftFields = {
  title: 'Code Reviewer',
  slug: 'code-reviewer',
  description: 'Strict code review',
  agent: 'claude-code',
  model: 'claude-sonnet',
  effort: 'high',
  skills: 'code-review, git',
  mcp: 'github',
  instructions: 'Review changes carefully.',
}

describe('role-editor-draft', () => {
  it('treats initial template/copy/edit state as clean and clears dirty on revert', () => {
    expect(isRoleDraftDirty(BASE, BASE)).toBe(false)

    const edited: RoleDraftFields = { ...BASE, title: 'Code Reviewer v2' }
    expect(isRoleDraftDirty(edited, BASE)).toBe(true)

    const reverted: RoleDraftFields = { ...edited, title: '  Code Reviewer  ' }
    expect(isRoleDraftDirty(reverted, BASE)).toBe(false)
  })

  it('normalizes list inputs, casing of slug, and CRLF line endings', () => {
    const equivalent: RoleDraftFields = {
      ...BASE,
      slug: ' CODE-REVIEWER ',
      skills: 'code-review， git, code-review,\n',
      instructions: 'Review changes carefully.\r\n',
    }
    expect(isRoleDraftDirty(equivalent, BASE)).toBe(false)
    expect(parseRoleListInput('a, b， a\nc')).toEqual(['a', 'b', 'c'])
  })

  it('detects dirty changes across every editable field', () => {
    const fields: Array<keyof RoleDraftFields> = [
      'title',
      'slug',
      'description',
      'agent',
      'model',
      'effort',
      'skills',
      'mcp',
      'instructions',
    ]
    for (const field of fields) {
      expect(isRoleDraftDirty({ ...BASE, [field]: `${BASE[field]}-changed` }, BASE)).toBe(true)
    }
  })

  it('validates required fields, slug rules, conflicts, and size limit', () => {
    const taken = new Set(['existing-role', 'code-reviewer'])
    const okPreview = buildRolePreviewMarkdown({
      title: BASE.title,
      description: BASE.description,
      agent: BASE.agent,
      model: BASE.model,
      effort: BASE.effort,
      skills: ['code-review', 'git'],
      mcp: ['github'],
      instructions: BASE.instructions,
    })
    const okBytes = new TextEncoder().encode(okPreview).length

    expect(
      validateRoleDraft({
        title: '   ',
        slug: 'my-role',
        instructions: 'Hello',
        previousSlug: null,
        existingUserSlugs: taken,
        previewBytes: okBytes,
      }),
    ).toBe('titleRequired')

    expect(
      validateRoleDraft({
        title: 'My Role',
        slug: '  ',
        instructions: 'Hello',
        previousSlug: null,
        existingUserSlugs: taken,
        previewBytes: okBytes,
      }),
    ).toBe('slugRequired')

    expect(
      validateRoleDraft({
        title: 'My Role',
        slug: 'bad..slug',
        instructions: 'Hello',
        previousSlug: null,
        existingUserSlugs: taken,
        previewBytes: okBytes,
      }),
    ).toBe('slugInvalid')

    expect(
      validateRoleDraft({
        title: 'My Role',
        slug: 'existing-role',
        instructions: 'Hello',
        previousSlug: null,
        existingUserSlugs: taken,
        previewBytes: okBytes,
      }),
    ).toBe('slugExists')

    // Editing a role with its own previousSlug does not trigger a conflict.
    expect(
      validateRoleDraft({
        title: 'Code Reviewer',
        slug: 'code-reviewer',
        instructions: 'Hello',
        previousSlug: 'code-reviewer',
        existingUserSlugs: taken,
        previewBytes: okBytes,
      }),
    ).toBeNull()

    expect(
      validateRoleDraft({
        title: 'My Role',
        slug: 'my-role',
        instructions: '   ',
        previousSlug: null,
        existingUserSlugs: taken,
        previewBytes: okBytes,
      }),
    ).toBe('instructionsRequired')

    expect(
      validateRoleDraft({
        title: 'My Role',
        slug: 'my-role',
        instructions: 'Hello',
        previousSlug: null,
        existingUserSlugs: taken,
        previewBytes: ROLE_FILE_BYTES + 1,
      }),
    ).toBe('tooLarge')
  })

  it('keeps edits made during save dirty against the saved snapshot and allows re-saving the persisted slug (#6996)', () => {
    const savedSnapshot: RoleDraftFields = { ...BASE }
    const editedDuringSave: RoleDraftFields = {
      ...BASE,
      instructions: `${BASE.instructions}\nCheck edge cases too.`,
    }
    expect(isRoleDraftDirty(editedDuringSave, savedSnapshot)).toBe(true)
    expect(isRoleDraftDirty(savedSnapshot, savedSnapshot)).toBe(false)

    // After creating or renaming to a new slug and staying on the editor, the persisted slug is not a conflict.
    const takenAfterSave = new Set(['existing-role', 'my-new-role'])
    expect(
      validateRoleDraft({
        title: 'My New Role',
        slug: 'my-new-role',
        instructions: editedDuringSave.instructions,
        previousSlug: 'my-new-role',
        existingUserSlugs: takenAfterSave,
        previewBytes: 128,
      }),
    ).toBeNull()
  })

  it('detects case-insensitive slug conflicts on create and rename while allowing in-place and case-only edits (#7130)', () => {
    const taken = new Set(['Review', 'alpha'])

    expect(hasRoleSlugConflict('review', taken, null)).toBe(true)
    expect(hasRoleSlugConflict('REVIEW', taken, null)).toBe(true)
    expect(hasRoleSlugConflict('review', taken, 'alpha')).toBe(true)
    expect(hasRoleSlugConflict('Review', taken, 'Review')).toBe(false)
    expect(hasRoleSlugConflict('review', taken, 'Review')).toBe(false)

    // When both Review and review already exist on a case-sensitive host, case-only rename conflicts,
    // while editing review in place remains allowed.
    const bothCases = new Set(['Review', 'review'])
    expect(hasRoleSlugConflict('review', bothCases, 'Review')).toBe(true)
    expect(hasRoleSlugConflict('review', bothCases, 'review')).toBe(false)

    expect(
      validateRoleDraft({
        title: 'Review',
        slug: 'review',
        instructions: 'NEW',
        previousSlug: null,
        existingUserSlugs: taken,
        previewBytes: 64,
      }),
    ).toBe('slugExists')
  })

  it('enforces single-source title and description max lengths by Unicode code points (#7133)', () => {
    expect(ROLE_TITLE_CHARS).toBe(100)
    const empty = new Set<string>()

    expect(
      validateRoleDraft({
        title: 'a'.repeat(ROLE_TITLE_CHARS),
        slug: 'title-ok',
        instructions: 'BODY',
        previousSlug: null,
        existingUserSlugs: empty,
        previewBytes: 256,
      }),
    ).toBeNull()

    // 99 ASCII + 1 emoji = 100 code points (101 UTF-16 code units): allowed without splitting.
    const emojiAtBoundary = `${'a'.repeat(ROLE_TITLE_CHARS - 1)}😀`
    expect(
      validateRoleDraft({
        title: emojiAtBoundary,
        slug: 'title-emoji',
        instructions: 'BODY',
        previousSlug: null,
        existingUserSlugs: empty,
        previewBytes: 256,
      }),
    ).toBeNull()
    expect(sliceRoleChars(emojiAtBoundary, ROLE_TITLE_CHARS)).toBe(emojiAtBoundary)
    expect(sliceRoleChars(`${emojiAtBoundary}😀`, ROLE_TITLE_CHARS)).toBe(emojiAtBoundary)
    expect(sliceRoleChars(`${'a'.repeat(ROLE_TITLE_CHARS)}😀`, ROLE_TITLE_CHARS)).toBe(
      'a'.repeat(ROLE_TITLE_CHARS),
    )

    // Surrounding whitespace collapses before counting.
    expect(
      validateRoleDraft({
        title: `  ${'a'.repeat(ROLE_TITLE_CHARS)}  `,
        slug: 'title-trimmed',
        instructions: 'BODY',
        previousSlug: null,
        existingUserSlugs: empty,
        previewBytes: 256,
      }),
    ).toBeNull()

    expect(
      validateRoleDraft({
        title: 'a'.repeat(ROLE_TITLE_CHARS + 1),
        slug: 'title-101',
        instructions: 'BODY',
        previousSlug: null,
        existingUserSlugs: empty,
        previewBytes: 256,
      }),
    ).toBe('titleTooLong')

    expect(
      validateRoleDraft({
        title: 'a'.repeat(120),
        slug: 'title-120',
        instructions: 'BODY',
        previousSlug: null,
        existingUserSlugs: empty,
        previewBytes: 256,
      }),
    ).toBe('titleTooLong')

    expect(
      validateRoleDraft({
        title: 'Valid',
        description: 'd'.repeat(ROLE_DESCRIPTION_CHARS + 1),
        slug: 'desc-over',
        instructions: 'BODY',
        previousSlug: null,
        existingUserSlugs: empty,
        previewBytes: 1024,
      }),
    ).toBe('descriptionTooLong')
  })

  it('uses canonical YAML serialization byte counts around the 32 KiB limit (#7134)', () => {
    const empty = new Set<string>()
    const body32742 = 'x'.repeat(32742)

    // "Review #1" needs YAML quoting because of " #", pushing total to 32,770 bytes (> 32 KiB).
    const hashPreview = buildRolePreviewMarkdown({
      title: 'Review #1',
      description: '',
      agent: '',
      model: '',
      effort: '',
      skills: [],
      mcp: [],
      instructions: body32742,
    })
    expect(hashPreview).toContain('name: "Review #1"')
    expect(roleMarkdownBytes(hashPreview)).toBe(32770)
    expect(
      validateRoleDraft({
        title: 'Review #1',
        slug: 'review-hash',
        instructions: body32742,
        previousSlug: null,
        existingUserSlugs: empty,
        previewBytes: roleMarkdownBytes(hashPreview),
      }),
    ).toBe('tooLarge')

    // "Review:1" does not require YAML quotes, staying at 32,767 bytes (<= 32 KiB).
    const colonPreview = buildRolePreviewMarkdown({
      title: 'Review:1',
      description: '',
      agent: '',
      model: '',
      effort: '',
      skills: [],
      mcp: [],
      instructions: body32742,
    })
    expect(colonPreview).toContain('name: Review:1')
    expect(roleMarkdownBytes(colonPreview)).toBe(32767)
    expect(
      validateRoleDraft({
        title: 'Review:1',
        slug: 'review-colon',
        instructions: body32742,
        previousSlug: null,
        existingUserSlugs: empty,
        previewBytes: roleMarkdownBytes(colonPreview),
      }),
    ).toBeNull()
  })

  it('auto-generates valid slugs by trimming leading/trailing dots, hyphens, and underscores and collapsing dots', () => {
    expect(slugifyRoleTitle('.NET reviewer')).toBe('net-reviewer')
    expect(slugifyRoleTitle('../Evil Role!@#')).toBe('evil-role')
    expect(slugifyRoleTitle('.abc')).toBe('abc')
    expect(slugifyRoleTitle('._-Foo..Bar___')).toBe('foo.bar')
    expect(slugifyRoleTitle('a...b')).toBe('a.b')
    expect(slugifyRoleTitle('-abc-')).toBe('abc')
    expect(slugifyRoleTitle('v1..2 beta')).toBe('v1.2-beta')
    expect(slugifyRoleTitle('Café Über')).toBe('cafe-uber')
    expect(slugifyRoleTitle('Naïve Résumé — São Paulo')).toBe('naive-resume-sao-paulo')

    // Punctuation-only or non-ASCII-only titles yield an empty slug (matches existing behavior).
    expect(slugifyRoleTitle('...')).toBe('')
    expect(slugifyRoleTitle('._-')).toBe('')
    expect(slugifyRoleTitle('!@#$%')).toBe('')
    expect(slugifyRoleTitle('代码审查员')).toBe('')

    // Truncating to 64 characters must not leave a trailing dot, hyphen, or underscore.
    expect(slugifyRoleTitle(`${'a'.repeat(ROLE_SLUG_CHARS - 1)}.rest`)).toBe(
      'a'.repeat(ROLE_SLUG_CHARS - 1),
    )
    expect(slugifyRoleTitle(`${'a'.repeat(ROLE_SLUG_CHARS - 1)}-rest`)).toBe(
      'a'.repeat(ROLE_SLUG_CHARS - 1),
    )
    expect(slugifyRoleTitle(`${'a'.repeat(ROLE_SLUG_CHARS - 1)}_rest`)).toBe(
      'a'.repeat(ROLE_SLUG_CHARS - 1),
    )
    expect(slugifyRoleTitle(`${'a'.repeat(ROLE_SLUG_CHARS - 4)}._-.tail`)).toBe(
      'a'.repeat(ROLE_SLUG_CHARS - 4),
    )

    const samples = [
      '.NET reviewer',
      '../Evil Role!@#',
      '.abc',
      '...foo...bar...',
      '___role___',
      `${'x'.repeat(80)}.md`,
      `${'x'.repeat(63)}.y`,
      `${'x'.repeat(63)}-y`,
      `${'x'.repeat(63)}_y`,
      '...',
      '代码审查员',
    ]
    for (const sample of samples) {
      const slug = slugifyRoleTitle(sample)
      expect(slug === '' || validRoleSlug(slug)).toBe(true)
    }
  })

  it('reports slugInvalidStart when a manually entered slug does not start with a letter or digit', () => {
    const empty = new Set<string>()
    for (const badStart of ['.net-reviewer', '-abc', '_abc', '.', '..foo', '@role', '中文']) {
      expect(roleSlugError(badStart)).toBe('slugInvalidStart')
      expect(
        validateRoleDraft({
          title: 'Role',
          slug: badStart,
          instructions: 'BODY',
          previousSlug: null,
          existingUserSlugs: empty,
          previewBytes: 64,
        }),
      ).toBe('slugInvalidStart')
    }

    for (const badBody of ['bad..slug', 'abc.', 'abc-', 'abc_', 'a b', 'a'.repeat(65)]) {
      expect(roleSlugError(badBody)).toBe('slugInvalid')
    }

    expect(roleSlugError('net-reviewer')).toBeNull()
    expect(roleSlugError('v1.2_beta-3')).toBeNull()
  })

  it('autoRoleSlug falls back to deduplicated my-role slugs for non-ASCII names and empty for blank titles', () => {
    expect(autoRoleSlug('', new Set())).toBe('')
    expect(autoRoleSlug('   ', new Set())).toBe('')
    expect(autoRoleSlug('Café Über', new Set())).toBe('cafe-uber')
    expect(autoRoleSlug('代码审查员', new Set())).toBe(DEFAULT_ROLE_SLUG)
    expect(autoRoleSlug('🦊🚀', new Set(['my-role']))).toBe('my-role-2')
    expect(autoRoleSlug('代码审查员', new Set(['MY-ROLE', 'my-role-2']))).toBe('my-role-3')
    expect(uniqueRoleSlug('my-role', new Set(['my-role', 'my-role-2']))).toBe('my-role-3')
  })
})
