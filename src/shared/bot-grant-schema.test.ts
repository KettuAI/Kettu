import { describe, expect, it } from 'vitest'
import {
  BOT_GRANT_INPUT_SCHEMA,
  BOT_GRANT_KEYS,
  BOT_GRANT_VARIANT_SPECS,
  isBotGrant,
  parseBotGrantInput,
} from './bot-grant-schema'

describe('bot-grant-schema single source of truth', () => {
  it('keeps BOT_GRANT_INPUT_SCHEMA and BOT_GRANT_KEYS aligned with BOT_GRANT_VARIANT_SPECS', () => {
    expect(BOT_GRANT_INPUT_SCHEMA.anyOf).toHaveLength(BOT_GRANT_VARIANT_SPECS.length)
    for (let i = 0; i < BOT_GRANT_VARIANT_SPECS.length; i++) {
      const spec = BOT_GRANT_VARIANT_SPECS[i]!
      const schema = BOT_GRANT_INPUT_SCHEMA.anyOf[i] as {
        properties: Record<string, unknown>
        required: string[]
        additionalProperties: boolean
      }
      expect(schema.additionalProperties).toBe(false)
      expect(schema.required).toEqual([...spec.required])
      expect(Object.keys(schema.properties).sort()).toEqual([...BOT_GRANT_KEYS[spec.kind]].sort())
      if (spec.kind !== 'ssh') {
        expect(schema.properties).not.toHaveProperty('serverId')
      } else {
        expect(schema.properties).toHaveProperty('serverId')
        expect(schema.properties).not.toHaveProperty('hostId')
        const levelProp = schema.properties.level as { enum: string[]; description: string }
        expect(levelProp.enum).toEqual(['exec'])
        expect(levelProp.description.toLowerCase()).toContain('full access')
      }
    }
  })

  it('accepts valid local/remote/ssh grants and strips only empty cross-variant placeholders', () => {
    const localProject = parseBotGrantInput({
      kind: 'project',
      hostId: null,
      path: '/repo',
      level: 'full',
      serverId: '',
      hostName: '',
      name: null,
    })
    expect(localProject).toEqual({
      ok: true,
      grant: { kind: 'project', hostId: null, path: '/repo', level: 'full' },
    })
    expect(isBotGrant(localProject.ok ? localProject.grant : null)).toBe(true)

    const sshGrant = parseBotGrantInput({
      kind: 'ssh',
      serverId: 'prod-1',
      level: 'exec',
      hostId: null,
      hostName: '',
      path: '',
      name: 'Prod',
    })
    expect(sshGrant).toEqual({
      ok: true,
      grant: { kind: 'ssh', serverId: 'prod-1', name: 'Prod', level: 'exec' },
    })

    // Non-empty cross-variant fields and unknown keys must be rejected.
    expect(
      parseBotGrantInput({
        kind: 'project',
        hostId: null,
        path: '/repo',
        level: 'full',
        serverId: 'prod-1',
      }),
    ).toEqual({ ok: false })
    expect(
      parseBotGrantInput({
        kind: 'project',
        hostId: null,
        path: '/repo',
        level: 'full',
        extra: '',
      }),
    ).toEqual({ ok: false })
    expect(
      parseBotGrantInput({
        kind: 'ssh',
        serverId: 'prod-1',
        level: 'full',
      }),
    ).toEqual({ ok: false })
    // Tool input rejects SSH level "read" while stored-grant validation still accepts legacy records.
    expect(
      parseBotGrantInput({
        kind: 'ssh',
        serverId: 'prod-1',
        level: 'read',
      }),
    ).toEqual({ ok: false })
    expect(
      isBotGrant({
        kind: 'ssh',
        serverId: 'prod-1',
        level: 'read',
      }),
    ).toBe(true)
  })

  it('allows only already-held mcp_tool grants to round-trip and refuses new ones', () => {
    const held = [{ kind: 'mcp_tool' as const, server: 'gh', tool: 'list_issues' }]
    expect(
      parseBotGrantInput({ kind: 'mcp_tool', server: 'gh', tool: 'list_issues' }, held),
    ).toEqual({ ok: true, grant: held[0] })
    expect(
      parseBotGrantInput({ kind: 'mcp_tool', server: 'gh', tool: 'delete_repo' }, held),
    ).toEqual({ ok: false })
    expect(parseBotGrantInput({ kind: 'mcp_tool', server: 'gh', tool: 'list_issues' })).toEqual({
      ok: false,
    })
  })
})
