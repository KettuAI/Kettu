import { describe, expect, it } from 'vitest'
import { terminalTabTooltip } from './terminal-tab-tooltip'

describe('terminalTabTooltip', () => {
  it('leads with the explicit name and appends a differing automatic title before owner', () => {
    expect(
      terminalTabTooltip({
        name: 'First check',
        automatic: 'pwsh',
        owner: 'Codex',
      }),
    ).toBe('First check · pwsh · Codex')
  })

  it('preserves non-ASCII explicit names alongside the shell title and owner', () => {
    expect(
      terminalTabTooltip({
        name: '归档故障只读来源核验',
        automatic: 'pwsh',
        owner: 'Codex',
      }),
    ).toBe('归档故障只读来源核验 · pwsh · Codex')
  })

  it('omits automatic when it matches the explicit name', () => {
    expect(
      terminalTabTooltip({
        name: 'pwsh',
        automatic: 'pwsh',
        owner: 'Codex',
        dotLabel: 'Running',
      }),
    ).toBe('pwsh · Codex · Running')
  })

  it('falls back to automatic when the terminal is unnamed or name is blank', () => {
    expect(
      terminalTabTooltip({
        name: null,
        automatic: 'zsh',
      }),
    ).toBe('zsh')

    expect(
      terminalTabTooltip({
        name: '   ',
        automatic: 'npm test',
        owner: 'Claude',
        dotLabel: 'New output',
      }),
    ).toBe('npm test · Claude · New output')
  })

  it('prefers controlNote over owner and shared, and appends dotLabel last', () => {
    expect(
      terminalTabTooltip({
        name: 'Dev server',
        automatic: 'vite',
        controlNote: 'Codex is using this tab',
        owner: 'Codex',
        shared: 'Shared with Codex',
        dotLabel: 'Running',
      }),
    ).toBe('Dev server · vite · Codex is using this tab · Running')
  })

  it('includes shared label for user-named terminals without an agent owner', () => {
    expect(
      terminalTabTooltip({
        name: 'Build watcher',
        automatic: 'pnpm dev',
        owner: null,
        shared: 'Shared with Claude',
        dotLabel: 'Waiting for password',
      }),
    ).toBe('Build watcher · pnpm dev · Shared with Claude · Waiting for password')
  })

  it('handles an empty automatic title when an explicit name is set', () => {
    expect(
      terminalTabTooltip({
        name: 'Logs',
        automatic: '',
        dotLabel: 'New output',
      }),
    ).toBe('Logs · New output')
  })
})
