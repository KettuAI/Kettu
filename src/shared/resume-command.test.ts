import { describe, expect, it } from 'vitest'
import { resumeCommand } from './resume-command'

const claude = { agentId: 'claude-code', acpSessionId: 'abc-123' } as const

describe('the command that resumes a session', () => {
  it.each([
    ['C:\\work\\app', '"C:\\work\\app"'],
    ['C:\\My Apps\\app', '"C:\\My Apps\\app"'],
    ['C:\\项目\\应用', '"C:\\项目\\应用"'],
    ['C:\\a&calc', '"C:\\a&calc"'],
    ["C:\\O'Neil", '"C:\\O\'Neil"'],
    ['C:\\a$(calc)', "'C:\\a$(calc)'"],
    ['C:\\a`b', "'C:\\a`b'"],
    ['C:\\a\u201d;calc', "'C:\\a\u201d;calc'"],
    ['C:\\', '"C:\\."'],
    ['\\\\server\\share', '"\\\\server\\share"'],
  ])('is two lines on Windows, with %s quoted', (folder, quoted) => {
    expect(resumeCommand(claude, folder)).toBe(`pushd ${quoted}\nclaude --resume abc-123`)
  })

  it('is left out when no quotes hold for every shell of Windows', () => {
    for (const folder of ['C:\\$(a)&calc', "C:\\$(a)'b", 'C:\\a"b', 'C:\\a\nb']) {
      expect(resumeCommand(claude, folder)).toBeNull()
    }
    expect(resumeCommand({ ...claude, acpSessionId: "$(a)'b" }, 'C:\\work')).toBeNull()
  })

  it('stays one line on macOS and Linux', () => {
    expect(resumeCommand(claude, '/work/app')).toBe('cd /work/app && claude --resume abc-123')
    expect(resumeCommand({ ...claude, agentId: 'codex' }, "/w/a & $(b)'c")).toBe(
      "cd '/w/a & $(b)'\\''c' && codex resume abc-123",
    )
  })
})
