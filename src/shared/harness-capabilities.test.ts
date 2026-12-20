import { describe, expect, it } from 'vitest'
import { resolveHarnessCapabilities } from './harness-capabilities'

describe('resolveHarnessCapabilities for Antigravity rewind', () => {
  it('marks rewind as supported via native per-turn fork on agy 1.5.28+ and keeps fileRewind unavailable', () => {
    const preInit = resolveHarnessCapabilities('antigravity', {
      forkSession: true,
      forkAtMessage: true,
      forkAtMessageFallback: true,
      rewind: true,
      prompt: null,
      mcpHttp: null,
    })
    expect(preInit.find((item) => item.id === 'rewind')).toEqual({
      id: 'rewind',
      status: 'supported',
      note: 'agyRewindViaFork',
    })
    expect(preInit.find((item) => item.id === 'fileRewind')).toEqual({
      id: 'fileRewind',
      status: 'unavailable',
      gapReason: 'upstream',
    })
  })

  it('downgrades rewind to unavailable with version guidance on agy older than 1.5.28', () => {
    const v26PreInit = resolveHarnessCapabilities('antigravity', {
      forkSession: true,
      forkAtMessage: false,
      forkAtMessageFallback: true,
      prompt: null,
      mcpHttp: null,
    })
    expect(v26PreInit.find((item) => item.id === 'rewind')).toEqual({
      id: 'rewind',
      status: 'unavailable',
      gapReason: 'upstream',
      note: 'agyRewindMinVersion',
    })

    const v22Initialized = resolveHarnessCapabilities('antigravity', {
      forkSession: false,
      forkAtMessage: false,
      prompt: { image: true },
      mcpHttp: true,
    })
    expect(v22Initialized.find((item) => item.id === 'rewind')).toEqual({
      id: 'rewind',
      status: 'unavailable',
      gapReason: 'upstream',
      note: 'agyRewindMinVersion',
    })
  })
})

describe('resolveHarnessCapabilities for ZCode MCP', () => {
  it('marks MCP as supported by default and when mcpHttp is true, and downgrades when mcpHttp is false', () => {
    expect(resolveHarnessCapabilities('zcode').find((item) => item.id === 'mcp')).toEqual({
      id: 'mcp',
      status: 'supported',
    })
    expect(
      resolveHarnessCapabilities('zcode', { mcpHttp: true }).find((item) => item.id === 'mcp'),
    ).toEqual({
      id: 'mcp',
      status: 'supported',
    })
    expect(
      resolveHarnessCapabilities('zcode', { mcpHttp: false }).find((item) => item.id === 'mcp'),
    ).toEqual({
      id: 'mcp',
      status: 'unavailable',
      gapReason: 'upstream',
      note: 'zcodeMcpMinVersion',
    })
  })
})
