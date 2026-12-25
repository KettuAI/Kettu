import { describe, expect, it } from 'vitest'
import { formatMcpCommand, splitCommand } from './mcp-command'

describe('splitCommand', () => {
  it('preserves Windows drive-letter paths without stripping backslashes', () => {
    expect(splitCommand('claude mcp add foo -- C:\\tools\\mcp-server.exe')).toEqual([
      'claude',
      'mcp',
      'add',
      'foo',
      '--',
      'C:\\tools\\mcp-server.exe',
    ])
    expect(
      splitCommand('npx -y @modelcontextprotocol/server-filesystem C:\\Users\\me\\Documents'),
    ).toEqual(['npx', '-y', '@modelcontextprotocol/server-filesystem', 'C:\\Users\\me\\Documents'])
    expect(splitCommand('D:\\bin\\srv.cmd --root C:\\Users\\me\\')).toEqual([
      'D:\\bin\\srv.cmd',
      '--root',
      'C:\\Users\\me\\',
    ])
  })

  it('preserves Windows UNC paths', () => {
    expect(splitCommand('\\\\server\\share\\mcp-server.exe')).toEqual([
      '\\\\server\\share\\mcp-server.exe',
    ])
    expect(
      splitCommand(
        'claude mcp add corp -- \\\\fileserver\\share\\bin\\mcp.exe --dir \\\\fileserver\\share\\data',
      ),
    ).toEqual([
      'claude',
      'mcp',
      'add',
      'corp',
      '--',
      '\\\\fileserver\\share\\bin\\mcp.exe',
      '--dir',
      '\\\\fileserver\\share\\data',
    ])
  })

  it('handles paths with spaces both quoted and unquoted', () => {
    expect(
      splitCommand('"C:\\Program Files\\My Server\\mcp.exe" --dir "C:\\Users\\My Name\\Documents"'),
    ).toEqual(['C:\\Program Files\\My Server\\mcp.exe', '--dir', 'C:\\Users\\My Name\\Documents'])
    expect(
      splitCommand("'C:\\Program Files\\My Server\\mcp.exe' --dir 'C:\\Users\\My Name\\Documents'"),
    ).toEqual(['C:\\Program Files\\My Server\\mcp.exe', '--dir', 'C:\\Users\\My Name\\Documents'])
    expect(splitCommand('"\\\\server\\share\\My Tools\\mcp.exe"')).toEqual([
      '\\\\server\\share\\My Tools\\mcp.exe',
    ])
    expect(splitCommand('/Users/me/My\\ Tools/mcp-server --dir C:\\Program\\ Files\\data')).toEqual(
      ['/Users/me/My Tools/mcp-server', '--dir', 'C:\\Program Files\\data'],
    )
    expect(splitCommand('C:\\Program Files\\mcp.exe')).toEqual(['C:\\Program', 'Files\\mcp.exe'])
  })

  it('treats an unquoted backslash before space as an escaped space and keeps quoted trailing backslashes separate', () => {
    // Unquoted `\\ ` is indistinguishable from an escaped space, so it joins into one word.
    expect(splitCommand('C:\\dir\\ next')).toEqual(['C:\\dir next'])
    // Single-quoting keeps the trailing backslash separate from the next argument.
    expect(splitCommand("'C:\\dir\\' next")).toEqual(['C:\\dir\\', 'next'])
  })

  it('handles backslashes inside single and double quotes', () => {
    expect(splitCommand("'C:\\tools\\mcp.exe' 'a\\ b' 'a\\\"b' 'a\\\\b'")).toEqual([
      'C:\\tools\\mcp.exe',
      'a\\ b',
      'a\\"b',
      'a\\\\b',
    ])
    expect(splitCommand('"say \\"hello\\"" "C:\\dir\\ sub" "C:\\dir\\\'sub\'"')).toEqual([
      'say "hello"',
      'C:\\dir\\ sub',
      "C:\\dir\\'sub'",
    ])
    // A trailing `\"` inside double quotes escapes the closing quote, leaving the quote open.
    expect(splitCommand('"C:\\dir\\"')).toBeNull()
  })

  it('keeps existing shell-style quoting and escaping working', () => {
    expect(splitCommand('')).toEqual([])
    expect(splitCommand('   \t  ')).toEqual([])
    expect(splitCommand('npx -y @modelcontextprotocol/server-memory')).toEqual([
      'npx',
      '-y',
      '@modelcontextprotocol/server-memory',
    ])
    expect(splitCommand("cmd 'don'\\''t' foo\\\"bar foo\\'bar \"\" ''")).toEqual([
      'cmd',
      "don't",
      'foo"bar',
      "foo'bar",
      '',
      '',
    ])
    expect(splitCommand('foo"bar baz"qux')).toEqual(['foobar bazqux'])
    expect(splitCommand("cmd 'unclosed")).toBeNull()
    expect(splitCommand('cmd "unclosed')).toBeNull()
  })
})

describe('formatMcpCommand round-trip with splitCommand', () => {
  const cases: Array<[string, string, string[]]> = [
    ['Windows drive path', 'C:\\tools\\mcp-server.exe', ['--dir', 'C:\\Users\\me\\Documents']],
    [
      'Windows path with spaces',
      'C:\\Program Files\\My Server\\mcp.exe',
      ['--dir', 'C:\\Users\\My Name\\Documents'],
    ],
    ['Windows path with trailing backslash before next arg', 'C:\\dir\\', ['next']],
    [
      'Windows path with apostrophe and backslash',
      "C:\\Users\\O'Brien\\mcp.exe",
      ["a\\'b", "a'\\"],
    ],
    ['UNC paths', '\\\\server\\share\\mcp-server.exe', ['--dir', '\\\\server\\share\\My Folder\\']],
    ['existing POSIX command', 'npx', ['-y', '@modelcontextprotocol/server-memory', '', 'a "b"']],
  ]

  for (const [label, command, args] of cases) {
    it(`round-trips ${label} without distortion`, () => {
      const formatted = formatMcpCommand(command, args)
      expect(splitCommand(formatted)).toEqual([command, ...args])
      // Re-saving and reopening produces the exact same formatted line and words.
      const reopened = splitCommand(formatted)!
      expect(formatMcpCommand(reopened[0]!, reopened.slice(1))).toBe(formatted)
    })
  }
})
