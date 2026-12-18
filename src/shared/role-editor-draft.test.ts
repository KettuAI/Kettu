import { describe, expect, it } from 'vitest'
import {
  ROLE_FILE_BYTES,
  buildRolePreviewMarkdown,
  isRoleDraftDirty,
  parseRoleListInput,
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
})
