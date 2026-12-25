import { describe, expect, it } from 'vitest'
import { formatMcpCommand, splitCommand } from '@shared/mcp-command'
import { parseMcpPaste } from './mcp-paste'

describe('parseMcpPaste', () => {
  it('preserves Windows drive paths in claude mcp add and bare commands', () => {
    const [claude] = parseMcpPaste('claude mcp add foo -- C:\\tools\\mcp-server.exe')
    expect(claude).toMatchObject({
      name: 'foo',
      spec: {
        type: 'stdio',
        command: 'C:\\tools\\mcp-server.exe',
        args: [],
      },
    })

    const [npx] = parseMcpPaste(
      'npx -y @modelcontextprotocol/server-filesystem C:\\Users\\me\\Documents',
    )
    expect(npx).toMatchObject({
      name: 'server-filesystem',
      spec: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', 'C:\\Users\\me\\Documents'],
      },
    })
  })

  it('preserves UNC paths and quoted Windows paths with spaces', () => {
    const [unc] = parseMcpPaste(
      '\\\\fileserver\\share\\mcp-server.exe --dir \\\\fileserver\\share\\data',
    )
    expect(unc).toMatchObject({
      name: 'mcp-server',
      spec: {
        type: 'stdio',
        command: '\\\\fileserver\\share\\mcp-server.exe',
        args: ['--dir', '\\\\fileserver\\share\\data'],
      },
    })

    const [spaced] = parseMcpPaste(
      '"C:\\Program Files\\My Server\\mcp.exe" --dir "C:\\Users\\My Name\\Docs"',
    )
    expect(spaced).toMatchObject({
      name: 'mcp',
      spec: {
        type: 'stdio',
        command: 'C:\\Program Files\\My Server\\mcp.exe',
        args: ['--dir', 'C:\\Users\\My Name\\Docs'],
      },
    })
  })

  it('keeps paste, save, reopen, and edit lossless under one command rule', () => {
    const pasted =
      'claude mcp add fs -- "C:\\Program Files\\MCP\\server.exe" \'C:\\dir\\\' next \\\\server\\share\\data'
    const [entry] = parseMcpPaste(pasted)
    expect(entry?.spec.type).toBe('stdio')
    if (!entry || entry.spec.type !== 'stdio') throw new Error('Expected stdio spec')
    expect(entry.spec.command).toBe('C:\\Program Files\\MCP\\server.exe')
    expect(entry.spec.args).toEqual(['C:\\dir\\', 'next', '\\\\server\\share\\data'])

    // Reopening the saved command in the edit form and saving again preserves every word.
    const edited = formatMcpCommand(entry.spec.command, entry.spec.args)
    const words = splitCommand(edited)
    expect(words).toEqual([
      'C:\\Program Files\\MCP\\server.exe',
      'C:\\dir\\',
      'next',
      '\\\\server\\share\\data',
    ])
  })
})
