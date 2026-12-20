import { describe, expect, it } from 'vitest'
import { CLI_AGENTS_STARTER, resolveCliSettings } from '@shared/cli-agents'
import { EXTERNAL_MCP_STARTER, isExternalStarter } from '@shared/external-mcp'
import { hostSettingsPart, readOnlyHostKeys, withHostSettings } from '@shared/remote/host-admin'
import { DEFAULT_SETTINGS } from '@shared/settings'
import {
  changedSections,
  hostSettings,
  mergeSettings,
  parseSettingsFile,
  reachesHost,
  validateSettingsPatch,
} from './settings-schema'

describe('cli.agents settings schema and isolation', () => {
  it('defaults cli.agents.enabled to false and keeps it independent from external MCP', () => {
    expect(DEFAULT_SETTINGS.cli?.agents.enabled).toBe(false)
    expect(resolveCliSettings(undefined)).toEqual({ agents: { enabled: false } })

    const parsed = parseSettingsFile({ version: 1 })
    expect(parsed.settings.cli).toEqual({ agents: { enabled: false } })
    expect(parsed.settings.mcp.kettu.external?.enabled).toBe(false)

    const patch = validateSettingsPatch({ cli: { agents: { enabled: true } } })
    const merged = mergeSettings(parsed.settings, patch)
    const changed = changedSections(parsed.settings, merged)
    expect(merged.cli).toEqual({ agents: { enabled: true } })
    expect(merged.mcp.kettu.external?.enabled).toBe(false)
    expect(changed.has('cli')).toBe(true)
    expect(reachesHost(changed)).toBe(true)

    const host = hostSettings(merged, 'en')
    expect(host.cli).toEqual({ agents: { enabled: true } })
  })

  it('rejects malformed cli settings patches', () => {
    expect(() => validateSettingsPatch({ cli: { agents: { enabled: 'yes' } } })).toThrow()
    expect(() => validateSettingsPatch({ cli: { agents: { extra: true } } })).toThrow()
    expect(() => validateSettingsPatch({ cli: { unknown: {} } })).toThrow()
    expect(() => validateSettingsPatch({ cli: {} })).toThrow()
  })

  it('keeps cli.agents read-only for paired remote hosts while projecting its state', () => {
    const enabledFile = mergeSettings(
      DEFAULT_SETTINGS,
      validateSettingsPatch({ cli: { agents: { enabled: true } } }),
    )

    const part = hostSettingsPart(enabledFile)
    expect(part.cli).toEqual({ agents: { enabled: true } })
    expect(withHostSettings(DEFAULT_SETTINGS, part).cli).toEqual({ agents: { enabled: true } })

    // Remote devices cannot write cli.agents.enabled
    expect(readOnlyHostKeys({ cli: { agents: { enabled: true } } })).toContain('cli')
  })

  it('keeps CLI_AGENTS_STARTER distinct from EXTERNAL_MCP_STARTER while both are external starters', () => {
    expect(CLI_AGENTS_STARTER).not.toBe(EXTERNAL_MCP_STARTER)
    expect(isExternalStarter(CLI_AGENTS_STARTER)).toBe(true)
    expect(isExternalStarter(EXTERNAL_MCP_STARTER)).toBe(true)
    expect(isExternalStarter('user-session-1')).toBe(false)
  })
})
