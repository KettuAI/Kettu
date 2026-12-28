import { expect, it } from 'vitest'
import type { McpServer } from '../connection'
import { SERVICE_NAME } from '../service-name'
import { MCP_RESUME_WAIT_VARIABLE, piLeftOut, piServers, SERVERS_VARIABLE } from './extension'
import { handMcpServers, mcpByExtension } from './mcp-extension'

const server = (name: string, replaces?: string[]): McpServer => ({
  type: 'http',
  name,
  url: 'http://127.0.0.1/mcp',
  headers: [],
  ...(replaces ? { replaces } : {}),
})

it("knows when an extension connects Pi's MCP servers (#10855)", () => {
  const by = (settings: unknown) => mcpByExtension(JSON.stringify(settings))
  expect(by({ packages: ['npm:pi-mcp-adapter'] })).toBe(true)
  expect(by({ packages: [{ source: 'npm:pi-mcp-adapter@7.0.1' }] })).toBe(true)
  expect(by({ packages: ['C:\\pi\\pi-mcp-adapter'] })).toBe(true)
  expect(by({ extensions: ['-builtin:mcp'] })).toBe(true)
  expect(by({ packages: ['npm:other'], extensions: ['+builtin:mcp'] })).toBe(false)
  expect(mcpByExtension('{')).toBe(false)
})

it('gives such an extension no settings it does not know', () => {
  expect(piServers([server(SERVICE_NAME)])[0]!.config).toHaveProperty('toolExposure')
  expect(piServers([server(SERVICE_NAME)], true)[0]!.config).toEqual({
    url: 'http://127.0.0.1/mcp',
  })
})

it("leaves out the tools of Pi's own servers that Kettu's stand in for", () => {
  expect(piLeftOut([server('docs')])).toEqual([])
  expect(piLeftOut([server('docs-kettu', ['docs', 'my-docs'])])).toEqual([
    '--exclude-tools',
    'mcp__docs__*,mcp__my_docs__*',
  ])
})

it('marks KETTU_MCP_RESUME_WAIT only when resuming with an enabled 3rd-party MCP server (#11245)', async () => {
  const env = { HOME: '/nonexistent-home-for-test' }
  const extraOnlyKettu: Record<string, string> = {}
  await handMcpServers([server(SERVICE_NAME)], env, 'darwin', [], extraOnlyKettu, true)
  expect(extraOnlyKettu[SERVERS_VARIABLE]).toBeDefined()
  expect(extraOnlyKettu[MCP_RESUME_WAIT_VARIABLE]).toBeUndefined()

  const extraFresh: Record<string, string> = {}
  await handMcpServers([server(SERVICE_NAME), server('dbx')], env, 'darwin', [], extraFresh, false)
  expect(extraFresh[MCP_RESUME_WAIT_VARIABLE]).toBeUndefined()

  const extraResumed: Record<string, string> = {}
  await handMcpServers([server(SERVICE_NAME), server('dbx')], env, 'darwin', [], extraResumed, true)
  expect(extraResumed[MCP_RESUME_WAIT_VARIABLE]).toBe('1')
})
