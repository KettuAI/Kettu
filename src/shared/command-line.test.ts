import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { cmdCommandLine, posixCommandLine, powershellCommandLine } from './command-line'

describe('command lines to paste', () => {
  it('passes every argument through a POSIX shell unchanged and runs nothing in it', () => {
    const args = [
      '/Applications/My Apps/Kettu.app',
      '/home/\u5f20\u4e09/\u9879\u76ee',
      "it's",
      '$(touch pwned) `id` $HOME',
      'a"b\\c;d&e|f',
      '',
    ]
    if (process.platform !== 'win32') {
      const script = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))'
      const line = posixCommandLine([process.execPath, '-e', script, '--', ...args])
      expect(JSON.parse(execFileSync('/bin/sh', ['-c', line], { encoding: 'utf8' }))).toEqual(args)
    }
    expect(posixCommandLine(['/opt/kettu', 'agents', 'list'])).toBe('/opt/kettu agents list')
  })

  it('calls a quoted path in PowerShell and doubles every kind of single quote', () => {
    expect(powershellCommandLine(['C:\\Program Files\\Kettu\\k.exe', 'agents', '$env:X'])).toBe(
      "& 'C:\\Program Files\\Kettu\\k.exe' agents '$env:X'",
    )
    expect(powershellCommandLine(['C:\\k.exe', "O'Neil\u2019s"])).toBe(
      "C:\\k.exe 'O''Neil\u2019\u2019s'",
    )
  })

  it('quotes for the Command Prompt and keeps variables from expanding', () => {
    expect(cmdCommandLine(['C:\\Users\\\u5f20 \u4e09\\k.exe', 'agents', 'a & b'])).toBe(
      '"C:\\Users\\\u5f20 \u4e09\\k.exe" agents "a & b"',
    )
    expect(cmdCommandLine(['%PATH%'])).toBe('""^%"PATH"^%""')
    expect(cmdCommandLine(['C:\\dir\\'])).toBe('C:\\dir\\')
    expect(cmdCommandLine(['C:\\my dir\\'])).toBe('"C:\\my dir\\\\"')
    expect(cmdCommandLine(['C:\\my dir\\\\'])).toBe('"C:\\my dir\\\\\\\\"')
    expect(cmdCommandLine(['a\\%b'])).toBe('"a\\\\"^%"b"')
  })

  it('returns null for Command Prompt arguments with double quotes or control characters', () => {
    for (const arg of [
      'a"b',
      'line1\nline2',
      'line1\rline2',
      'a\tb',
      'a\x00b',
      'a\x1bb',
      'a\x7fb',
    ]) {
      expect(cmdCommandLine(['kettu', arg])).toBeNull()
    }
  })
})
