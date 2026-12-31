import { describe, expect, it } from 'vitest'
import type { AgentId, ToolEntry } from '@shared/thread'
import type { PermissionRequest } from '../connection'
import { sideVerdict } from './side-gate'

function verdict(
  agentId: AgentId,
  tool: Partial<ToolEntry>,
  request: Partial<PermissionRequest> = {},
): string {
  return sideVerdict(agentId, tool as ToolEntry, request as PermissionRequest)
}

const claude = (toolName: string, tool: Partial<ToolEntry> = {}, over = {}): string =>
  verdict('claude-code', tool, { toolName, ...over })

describe('sideVerdict', () => {
  it('lets Claude Code look and stops the tools it does not know', () => {
    for (const name of ['Read', 'Grep', 'Glob', 'TodoWrite', 'Agent']) {
      expect(claude(name), name).toBe('go')
    }
    expect(claude('WebFetch')).toBe('run')
    for (const name of [
      'Write',
      'Edit',
      'MultiEdit',
      'NotebookEdit',
      'KillShell',
      'CronCreate',
      'EnterWorktree',
      'SendMessage',
      'Workflow',
      'NewInTheNextVersion',
      '',
    ]) {
      expect(claude(name), name).toBe('stop')
    }
    expect(claude('Agent', {}, { isolated: true })).toBe('stop')
  })

  it('runs commands that change nothing and stops the others', () => {
    const run = (rawInput: string): string => claude('Bash', { toolKind: 'execute', rawInput })
    expect(run('git log --oneline -5')).toBe('run')
    expect(run('rg TODO src | head')).toBe('run')
    expect(run('git push')).toBe('stop')
    expect(run('cat a > b')).toBe('stop')
    expect(run('rm -rf build')).toBe('stop')
    expect(claude('Bash', { toolKind: 'execute' })).toBe('stop')
  })

  it('leaves Kettu its own tools and stops those of every other server', () => {
    expect(
      claude('mcp__kettu__list_sessions', {}, { mcpTool: { server: 'kettu', tool: 'x' } }),
    ).toBe('go')
    expect(claude('mcp__linear__save', {}, { mcpTool: { server: 'linear', tool: 'save' } })).toBe(
      'stop',
    )
    // A server that only looks like Kettu's is not.
    expect(claude('mcp__kettu2__x', {}, { mcpTool: { server: 'kettu2', tool: 'x' } })).toBe('stop')
    expect(verdict('pi', { toolKind: 'read' }, { mcpTool: null })).toBe('stop')
  })

  it('goes by the kind of a tool where an agent gives no name', () => {
    expect(verdict('pi', { toolKind: 'read' })).toBe('go')
    expect(verdict('pi', { toolKind: 'edit' })).toBe('stop')
    expect(verdict('codex', { toolKind: 'execute', rawInput: 'ls -la' })).toBe('run')
    expect(verdict('codex', { toolKind: 'execute', rawInput: 'npm install' })).toBe('stop')
    expect(verdict('codex', { toolKind: 'other' })).toBe('stop')
  })

  it('uses PowerShell read-only rules when the permission request specifies powershell', () => {
    expect(
      verdict(
        'antigravity',
        {
          toolKind: 'execute',
          rawInput: 'Get-CimInstance Win32_OperatingSystem | Select-Object Caption',
        },
        { shell: 'powershell' },
      ),
    ).toBe('run')
    expect(
      verdict(
        'antigravity',
        { toolKind: 'execute', rawInput: 'Join-Path src index.ts' },
        { shell: 'powershell' },
      ),
    ).toBe('run')
    expect(
      verdict(
        'antigravity',
        { toolKind: 'execute', rawInput: 'Get-ChildItem | ForEach-Object "Remove-Item a"' },
        { shell: 'powershell' },
      ),
    ).toBe('stop')
  })
})
