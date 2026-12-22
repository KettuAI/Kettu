import { describe, expect, it } from 'vitest'
import type { ToolEntry } from './thread'
import {
  extractHookErrorPreview,
  extractHookExitCode,
  failedToolFallbackDetails,
  formatHookFailureMarkdown,
  formatHookFailureTitle,
  formatRawToolFailureOutput,
  hookFailureSummary,
  parseHookFailureEntry,
  parseHookFailureTitle,
  summarizeHookCommand,
  toolHasExpandableFailureDetail,
} from './hook-failure'

function toolEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: 'tool',
    id: 'e:1',
    title: 'Tool',
    toolKind: 'other',
    status: 'failed',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
    ...overrides,
  }
}

describe('parseHookFailureTitle', () => {
  it('parses Hook failed titles with long Windows PowerShell commands intact', () => {
    const command =
      'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\\Users\\alice\\.claude\\hooks\\guard-workflow.ps1"'
    expect(parseHookFailureTitle(`Hook failed: ${command}`)).toEqual({
      hookEvent: null,
      command,
      repeatCount: null,
    })
  })

  it('extracts parenthesized hook event, inline Event:command prefix, and repeat count', () => {
    expect(
      parseHookFailureTitle(
        'Hook failed (PreToolUse): powershell.exe -NoProfile -NonInteractive -File "C:\\hooks\\check.ps1" (×3)',
      ),
    ).toEqual({
      hookEvent: 'PreToolUse',
      command: 'powershell.exe -NoProfile -NonInteractive -File "C:\\hooks\\check.ps1"',
      repeatCount: 3,
    })

    expect(
      parseHookFailureTitle(
        'Hook failed: PostToolUse:powershell.exe -NoProfile -NonInteractive -Command "exit 1"',
      ),
    ).toEqual({
      hookEvent: 'PostToolUse',
      command: 'powershell.exe -NoProfile -NonInteractive -Command "exit 1"',
      repeatCount: null,
    })

    expect(parseHookFailureTitle('PreToolUse hook failed: node hooks/check.mjs')).toEqual({
      hookEvent: 'PreToolUse',
      command: 'node hooks/check.mjs',
      repeatCount: null,
    })
  })

  it('does not misparse Windows drive letters, URLs, or executable error colons as hook events', () => {
    expect(parseHookFailureTitle('Hook failed: C:\\Users\\alice\\hooks\\check.cmd')).toEqual({
      hookEvent: null,
      command: 'C:\\Users\\alice\\hooks\\check.cmd',
      repeatCount: null,
    })
    expect(parseHookFailureTitle('Hook failed: https://hooks.example.com/pre-tool')).toEqual({
      hookEvent: null,
      command: 'https://hooks.example.com/pre-tool',
      repeatCount: null,
    })
    expect(
      parseHookFailureTitle('Hook failed: powershell.exe: The system cannot find the file'),
    ).toEqual({
      hookEvent: null,
      command: 'powershell.exe: The system cannot find the file',
      repeatCount: null,
    })
  })

  it('returns null for ordinary non-hook tool titles', () => {
    expect(parseHookFailureTitle('Read src/app.ts')).toBeNull()
    expect(parseHookFailureTitle('grep "Hook failed" src/')).toBeNull()
    expect(parseHookFailureTitle('')).toBeNull()
  })
})

describe('summarizeHookCommand', () => {
  it('skips noisy Windows PowerShell bootstrap flags to surface the script name', () => {
    expect(
      summarizeHookCommand(
        'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\\Users\\alice\\.claude\\hooks\\guard-workflow.ps1"',
      ),
    ).toBe('powershell.exe · guard-workflow.ps1')

    expect(
      summarizeHookCommand(
        '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "& \'C:\\Users\\alice\\My Scripts\\dev loop.ps1\' -Strict"',
      ),
    ).toBe('powershell.exe · dev loop.ps1')

    expect(
      summarizeHookCommand(
        'pwsh.exe -NoProfile -NonInteractive -Command "Write-Error \'missing jq\'; exit 1"',
      ),
    ).toBe("pwsh.exe · Write-Error 'missing jq'; exit 1")

    expect(
      summarizeHookCommand(
        'powershell.exe -NoProfile -NonInteractive -EncodedCommand JABlAHIAcgA=',
      ),
    ).toBe('powershell.exe -EncodedCommand')
  })

  it('keeps upstream pre-truncated flag prefixes intact rather than dropping them', () => {
    expect(summarizeHookCommand('powershell.exe -NoProfile -NonInterac…')).toBe(
      'powershell.exe -NoProfile -NonInterac…',
    )
  })

  it('summarizes cmd.exe, POSIX shell wrappers, and direct interpreter script paths', () => {
    expect(summarizeHookCommand('cmd.exe /d /c "C:\\Users\\alice\\hooks\\check.cmd"')).toBe(
      'cmd.exe · check.cmd',
    )
    expect(summarizeHookCommand('/bin/bash -lc "/repo/.claude/hooks/pre-tool.sh"')).toBe(
      'bash · pre-tool.sh',
    )
    expect(summarizeHookCommand('node "C:\\Users\\alice\\hooks\\pre-tool.mjs"')).toBe(
      'node · pre-tool.mjs',
    )
  })
})

describe('parseHookFailureEntry and expandability', () => {
  const fullPsCommand =
    'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\\Users\\alice\\.claude\\hooks\\check-workflow.ps1"'

  it('builds a concise header summary with script name, exit code, and stderr preview while preserving the full command', () => {
    const markdown = formatHookFailureMarkdown({
      hookEvent: 'PreToolUse',
      command: fullPsCommand,
      exitCode: 1,
      stderr:
        'Cannot load C:\\Users\\alice\\.claude\\hooks\\check-workflow.ps1 because running scripts is disabled on this system.',
      stdout: 'debug line on stdout',
    })
    const entry = toolEntry({
      title: formatHookFailureTitle({ hookEvent: 'PreToolUse', command: fullPsCommand }),
      rawInput: fullPsCommand,
      content: [{ type: 'markdown', markdown }],
    })

    const parsed = parseHookFailureEntry(entry)
    expect(parsed).toMatchObject({
      hookEvent: 'PreToolUse',
      command: fullPsCommand,
      commandSummary: 'powershell.exe · check-workflow.ps1',
      exitCode: 1,
      errorPreview:
        'Cannot load C:\\Users\\alice\\.claude\\hooks\\check-workflow.ps1 because running scripts is disabled on this system.',
      hasExpandableDetail: true,
    })
    expect(hookFailureSummary(parsed!, 'PreToolUse hook')).toBe(
      'PreToolUse hook · powershell.exe · check-workflow.ps1 · exit 1 · Cannot load C:\\Users\\alice\\.claude\\hooks\\check-workflow.ps1 because running scripts is disabled on this system.',
    )
    expect(toolHasExpandableFailureDetail(entry)).toBe(true)
    expect(failedToolFallbackDetails(entry)).toEqual({
      command: fullPsCommand,
      titleDetail: null,
      rawInputDetail: null,
    })
  })

  it('recovers the full untruncated PowerShell command from rawInput when upstream truncated the title', () => {
    const entry = toolEntry({
      title: 'Hook failed: powershell.exe -NoProfile -NonInterac…',
      rawInput: JSON.stringify({
        hookEvent: 'PreToolUse',
        command: fullPsCommand,
      }),
      content: [],
    })

    const parsed = parseHookFailureEntry(entry)
    expect(parsed).toMatchObject({
      hookEvent: 'PreToolUse',
      command: fullPsCommand,
      commandSummary: 'powershell.exe · check-workflow.ps1',
      hasExpandableDetail: true,
    })
    expect(toolHasExpandableFailureDetail(entry)).toBe(true)
    expect(failedToolFallbackDetails(entry).command).toBe(fullPsCommand)
  })

  it('keeps hook failures with empty content and no rawInput expandable so users can inspect & copy', () => {
    const entry = toolEntry({
      title: `Hook failed: ${fullPsCommand}`,
      content: [],
    })
    expect(toolHasExpandableFailureDetail(entry)).toBe(true)
    expect(failedToolFallbackDetails(entry)).toEqual({
      command: fullPsCommand,
      titleDetail: null,
      rawInputDetail: null,
    })
  })

  it('makes non-hook failed tools with long titles expandable without affecting completed tools', () => {
    const longFailed = toolEntry({
      title: 'Failed to invoke external hook runner with powershell.exe -NoProfile -NonInteractive',
      status: 'failed',
      content: [],
    })
    expect(toolHasExpandableFailureDetail(longFailed)).toBe(true)
    expect(failedToolFallbackDetails(longFailed).titleDetail).toBe(longFailed.title)

    const longCompleted = toolEntry({
      title: 'Completed a very long informational step title that has no expandable body content',
      status: 'completed',
      content: [],
    })
    expect(toolHasExpandableFailureDetail(longCompleted)).toBe(false)
    expect(failedToolFallbackDetails(longCompleted)).toEqual({
      command: null,
      titleDetail: null,
      rawInputDetail: null,
    })
  })

  it('prefers stderr over stdout and ignores Command blocks when picking error preview', () => {
    const commandOnly = formatHookFailureMarkdown({
      hookEvent: 'PreToolUse',
      command: fullPsCommand,
      exitCode: 1,
      includeCommand: true,
    })
    expect(extractHookErrorPreview([{ type: 'markdown', markdown: commandOnly }])).toBeNull()
    expect(extractHookExitCode(null, [{ type: 'markdown', markdown: commandOnly }])).toBe(1)

    const withStderr = formatHookFailureMarkdown({
      hookEvent: 'PreToolUse',
      command: fullPsCommand,
      exitCode: 2,
      stdout: 'stdout banner',
      stderr: 'Hook blocked workflow deletion: protected workflow',
    })
    expect(withStderr.indexOf('stderr:')).toBeLessThan(withStderr.indexOf('stdout:'))
    expect(extractHookErrorPreview([{ type: 'markdown', markdown: withStderr }])).toBe(
      'Hook blocked workflow deletion: protected workflow',
    )
  })
})

describe('formatRawToolFailureOutput', () => {
  it('formats structured hook failure rawOutput with exit code, stderr, stdout, and command', () => {
    const formatted = formatRawToolFailureOutput({
      hookEvent: 'PreToolUse',
      source: 'user settings',
      command: 'powershell.exe -NoProfile -NonInteractive -Command "& \'C:\\hooks\\guard.ps1\'"',
      exitCode: 1,
      stderr: 'ParserError: Unexpected token in expression',
      stdout: 'starting hook',
    })
    expect(formatted).toContain('Hook: PreToolUse')
    expect(formatted).toContain('Source: user settings')
    expect(formatted).toContain('Exit code: 1')
    expect(formatted).toContain('ParserError: Unexpected token in expression')
    expect(formatted).toContain('starting hook')
    expect(formatted!.indexOf('stderr:')).toBeLessThan(formatted!.indexOf('stdout:'))
  })

  it('extracts plain strings, text blocks, and content arrays while ignoring empty metadata objects', () => {
    expect(formatRawToolFailureOutput('spawn powershell.exe ENOENT')).toBe(
      'spawn powershell.exe ENOENT',
    )
    expect(formatRawToolFailureOutput({ type: 'text', text: 'Permission denied' })).toBe(
      'Permission denied',
    )
    expect(
      formatRawToolFailureOutput({
        content: [
          { type: 'text', text: 'line 1' },
          { type: 'text', text: 'line 2' },
        ],
      }),
    ).toBe('line 1\nline 2')
    expect(formatRawToolFailureOutput({})).toBeNull()
    expect(formatRawToolFailureOutput({ metadata: { error: true } })).toBeNull()
  })
})
