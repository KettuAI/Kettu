import { describe, expect, it } from 'vitest'
import {
  ROLE_TITLE_CHARS,
  buildRolePreviewMarkdown,
  roleMarkdownBytes,
} from '@shared/role-editor-draft'
import { parseRole, roleBlock, serializeRole, type RoleDefinition } from './format'

describe('roles/format', () => {
  it('round-trips a full role definition through serializeRole and parseRole', () => {
    const input: RoleDefinition = {
      title: 'Code Reviewer: Strict #1',
      description: 'Reviews PRs for "correctness" & edge cases: zero nitpicks',
      suggests: {
        agent: 'claude-code',
        model: 'claude-opus-4-6',
        effort: 'high',
      },
      needs: {
        skills: ['code-review', 'git-workflow'],
        mcp: ['github', 'linear'],
      },
      body: 'You are a strict reviewer.\n\n- Check edge cases\n- Cite file paths',
    }
    const md = serializeRole(input)
    const parsed = parseRole(md)
    expect(parsed).toEqual({ ok: true, role: input })
  })

  it('round-trips YAML-like scalar strings without corrupting types', () => {
    const input: RoleDefinition = {
      title: 'true',
      description: '12345',
      suggests: {
        agent: 'codex',
        model: 'gpt-5:4',
        effort: 'null',
      },
      needs: { skills: [], mcp: [] },
      body: 'Verify every numeric invariant carefully.',
    }
    const md = serializeRole(input)
    const parsed = parseRole(md)
    expect(parsed).toEqual({ ok: true, role: input })
  })

  it('omits front matter when metadata is empty and guards bodies starting with ---', () => {
    const plain: RoleDefinition = {
      description: '',
      suggests: {},
      needs: { skills: [], mcp: [] },
      body: 'Just plain instructions.',
    }
    const plainMd = serializeRole(plain)
    expect(plainMd).toBe('Just plain instructions.\n')
    expect(parseRole(plainMd)).toEqual({ ok: true, role: plain })

    const dashed: RoleDefinition = {
      description: '',
      suggests: {},
      needs: { skills: [], mcp: [] },
      body: '---\nSection 1\n---\nDetails.',
    }
    const dashedMd = serializeRole(dashed)
    expect(dashedMd.startsWith('---\n{}\n---\n\n')).toBe(true)
    expect(parseRole(dashedMd)).toEqual({ ok: true, role: dashed })
  })

  it('rejects empty instructions on serialize and parse', () => {
    expect(() =>
      serializeRole({
        title: 'Empty',
        description: '',
        suggests: {},
        needs: { skills: [], mcp: [] },
        body: '   \n\t  ',
      }),
    ).toThrow(/empty/i)

    const parsed = parseRole('---\nname: Empty\n---\n   \n')
    expect(parsed.ok).toBe(false)
  })

  it('sanitizes title attributes in roleBlock', () => {
    expect(roleBlock('Reviewer "<strict>"\nmode', 'Check bugs.')).toBe(
      '<kettu-role name="Reviewer   strict   mode">\nCheck bugs.\n</kettu-role>',
    )
  })

  it('never splits UTF-16 surrogate pairs when parsing or serializing 100-char titles (#7133)', () => {
    const boundaryEmoji = `${'a'.repeat(ROLE_TITLE_CHARS - 1)}😀`
    const md = serializeRole({
      title: boundaryEmoji,
      description: '',
      suggests: {},
      needs: { skills: [], mcp: [] },
      body: 'BODY',
    })
    const parsed = parseRole(md)
    expect(parsed).toEqual({
      ok: true,
      role: {
        title: boundaryEmoji,
        description: '',
        suggests: {},
        needs: { skills: [], mcp: [] },
        body: 'BODY',
      },
    })

    // External hand-edited file exceeding 100 code points around an emoji truncates cleanly without lone surrogates.
    const overlong = parseRole(`---\nname: ${'a'.repeat(ROLE_TITLE_CHARS - 1)}😀😀\n---\n\nBODY\n`)
    expect(overlong.ok).toBe(true)
    if (overlong.ok) {
      expect(overlong.role.title).toBe(boundaryEmoji)
      expect(overlong.role.title?.isWellFormed()).toBe(true)
    }

    const overlongAt100 = parseRole(`---\nname: ${'a'.repeat(ROLE_TITLE_CHARS)}😀\n---\n\nBODY\n`)
    expect(overlongAt100.ok).toBe(true)
    if (overlongAt100.ok) {
      expect(overlongAt100.role.title).toBe('a'.repeat(ROLE_TITLE_CHARS))
      expect(overlongAt100.role.title?.isWellFormed()).toBe(true)
    }
  })

  it('produces byte-identical Markdown between buildRolePreviewMarkdown and serializeRole (#7134)', () => {
    const cases: RoleDefinition[] = [
      {
        title: 'Review #1',
        description: '',
        suggests: {},
        needs: { skills: [], mcp: [] },
        body: 'x'.repeat(32740),
      },
      {
        title: 'Review:1',
        description: '',
        suggests: {},
        needs: { skills: [], mcp: [] },
        body: 'x'.repeat(32742),
      },
      {
        title: 'Code   Reviewer: "strict" #2',
        description: 'Checks   edge cases & YAML: scalars',
        suggests: { agent: 'claude-code', model: 'gpt-5:4', effort: 'null' },
        needs: { skills: ['code-review', 'git'], mcp: ['github'] },
        body: 'Line 1\r\nLine 2',
      },
      {
        description: '',
        suggests: {},
        needs: { skills: [], mcp: [] },
        body: '---\nHeading\n---\nBody',
      },
    ]

    for (const def of cases) {
      const disk = serializeRole(def)
      const preview = buildRolePreviewMarkdown({
        title: def.title,
        description: def.description,
        agent: def.suggests.agent,
        model: def.suggests.model,
        effort: def.suggests.effort,
        skills: def.needs.skills,
        mcp: def.needs.mcp,
        instructions: def.body,
      })
      expect(preview).toBe(disk)
      expect(roleMarkdownBytes(preview)).toBe(Buffer.byteLength(disk, 'utf8'))
    }
  })
})
