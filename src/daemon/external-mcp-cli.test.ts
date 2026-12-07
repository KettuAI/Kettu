import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { mergeSettings, parseSettingsFile, validateSettingsPatch } from '../main/settings-schema'
import { parseCommand } from './args'

describe('kettu mcp CLI 参数解析', () => {
  it('将 `mcp connect` 透传给原生桥接，其余 `mcp` 子命令交由守护进程管理', () => {
    expect(parseCommand(['mcp', 'connect', 'kettu'])).toEqual({
      kind: 'mcp',
      args: ['mcp', 'connect', 'kettu'],
    })
    expect(parseCommand(['mcp', 'connect', 'github', '--agent', 'codex'])).toEqual({
      kind: 'mcp',
      args: ['mcp', 'connect', 'github', '--agent', 'codex'],
    })
    expect(parseCommand(['mcp'])).toEqual({ kind: 'mcp-status' })
    expect(parseCommand(['mcp', 'status'])).toEqual({ kind: 'mcp-status' })
    expect(parseCommand(['mcp', 'on'])).toEqual({ kind: 'mcp-set', patch: { enabled: true } })
    expect(parseCommand(['mcp', 'off'])).toEqual({ kind: 'mcp-set', patch: { enabled: false } })
    expect(parseCommand(['mcp', 'http', 'on'])).toEqual({
      kind: 'mcp-set',
      patch: { httpEnabled: true },
    })
    expect(parseCommand(['mcp', 'http', 'off'])).toEqual({
      kind: 'mcp-set',
      patch: { httpEnabled: false },
    })
    expect(parseCommand(['mcp', 'port', '4568'])).toEqual({
      kind: 'mcp-set',
      patch: { port: 4568 },
    })
    expect(parseCommand(['mcp', 'port', 'auto'])).toEqual({
      kind: 'mcp-set',
      patch: { port: 0 },
    })
    expect(parseCommand(['mcp', 'port', '0'])).toEqual({
      kind: 'mcp-set',
      patch: { port: 0 },
    })
    expect(parseCommand(['mcp', 'rotate-token'])).toEqual({ kind: 'mcp-rotate-token' })
  })

  it('拒绝非法端口与未知 mcp 子命令', () => {
    expect(parseCommand(['mcp', 'port', '80']).kind).toBe('usage')
    expect(parseCommand(['mcp', 'port', '70000']).kind).toBe('usage')
    expect(parseCommand(['mcp', 'http', 'maybe']).kind).toBe('usage')
    expect(parseCommand(['mcp', 'unknown']).kind).toBe('usage')
  })
})

describe('mcp.kettu.external 设置校验与合并', () => {
  it('旧配置缺省 external 时平滑回退默认关闭态', () => {
    const parsed = parseSettingsFile({
      version: DEFAULT_SETTINGS.version,
      mcp: { kettu: { off: ['codex'] } },
    })
    expect(parsed.settings.mcp.kettu.off).toEqual(['codex'])
    expect(parsed.settings.mcp.kettu.external).toEqual({
      enabled: false,
      httpEnabled: true,
      port: 0,
    })
  })

  it('支持按字段增量合并 external 且不覆盖 off', () => {
    const base = mergeSettings(DEFAULT_SETTINGS, { mcp: { kettu: { off: ['codex'] } } })
    const enabled = mergeSettings(base, {
      mcp: { kettu: { external: { enabled: true, port: 4568 } } },
    })
    expect(enabled.mcp.kettu.off).toEqual(['codex'])
    expect(enabled.mcp.kettu.external).toEqual({
      enabled: true,
      httpEnabled: true,
      port: 4568,
    })
    // 再修改 off 时保留 external
    const updatedOff = mergeSettings(enabled, { mcp: { kettu: { off: [] } } })
    expect(updatedOff.mcp.kettu.external).toEqual({
      enabled: true,
      httpEnabled: true,
      port: 4568,
    })
  })

  it('拒绝非法的端口与未知字段', () => {
    expect(() => validateSettingsPatch({ mcp: { kettu: { external: { port: 80 } } } })).toThrow(
      /port/,
    )
    expect(() =>
      validateSettingsPatch({ mcp: { kettu: { external: { unknown: true } as never } } }),
    ).toThrow(/Unknown setting/)
  })
})
