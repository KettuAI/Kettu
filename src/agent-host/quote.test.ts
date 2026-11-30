// Unit tests for POSIX, PowerShell, and CMD command formatting.

import { describe, expect, it } from 'vitest'
import {
  formatCommand,
  formatCommandForShell,
  quoteCmd,
  quotePosix,
  quotePowerShell,
} from './quote'

describe('shell command quoting and formatting', () => {
  it('formats POSIX commands with inline env vars', () => {
    expect(
      formatCommand(
        {
          command: '/usr/local/bin/agy',
          args: ['acp', '--login', '--gemini-dir', "/Users/o'neil/.gemini"],
          env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
        },
        'darwin',
      ),
    ).toBe(
      "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 /usr/local/bin/agy acp --login --gemini-dir '/Users/o'\\''neil/.gemini'",
    )
  })

  it('formats Windows commands in PowerShell syntax by default (#3294)', () => {
    const cmd = formatCommand(
      {
        command: 'C:\\Program Files\\Antigravity\\agy.exe',
        args: ['acp', '--login', '--gemini-dir', "C:\\Users\\O'Neil\\.kettu\\agents\\agy\\.gemini"],
        env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
      },
      'win32',
    )
    expect(cmd).toBe(
      "$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1'; & 'C:\\Program Files\\Antigravity\\agy.exe' acp --login --gemini-dir 'C:\\Users\\O''Neil\\.kettu\\agents\\agy\\.gemini'",
    )
    expect(cmd).not.toContain(' && ')
    expect(cmd).not.toContain('set "')
  })

  it('supports explicit CMD formatting as a fallback', () => {
    const cmd = formatCommandForShell(
      {
        command: 'C:\\Program Files\\Antigravity\\agy.exe',
        args: ['acp', '--login', '--gemini-dir', 'C:\\Users\\Me\\.gemini'],
        env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
      },
      'cmd',
    )
    expect(cmd).toBe(
      'set "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1" && "C:\\Program Files\\Antigravity\\agy.exe" acp --login --gemini-dir C:\\Users\\Me\\.gemini',
    )
  })

  it('quotes special tokens safely across shells', () => {
    expect(quotePosix('plain')).toBe('plain')
    expect(quotePosix('=zsh')).toBe("'=zsh'")
    expect(quotePowerShell('C:\\agy.exe')).toBe('C:\\agy.exe')
    expect(quotePowerShell('$env:FOO')).toBe("'$env:FOO'")
    expect(quoteCmd('a&b')).toBe('"a&b"')
  })
})
