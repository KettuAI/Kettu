import { describe, expect, it } from 'vitest'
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
})
