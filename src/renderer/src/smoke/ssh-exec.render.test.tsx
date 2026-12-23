import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SshExecEntry } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { SshExecEntry as SshExecCard } from '@renderer/features/session/entries/ssh-exec-entry'
import { applyLanguage } from '@renderer/lib/i18n'
import { useThreadsStore } from '@renderer/stores/threads'
import { seedStores } from './fixtures'

const SESSION = 'running'

const entryOf = (progress?: SshExecEntry['progress']): SshExecEntry => ({
  kind: 'ssh_exec',
  id: 'exec-1',
  targets: ['web-1', 'web-2'].map((alias) => ({
    id: `id-${alias}`,
    alias,
    endpoint: `${alias}.example`,
    tier: 'standard',
  })),
  command: 'uptime',
  hasProduction: false,
  highRiskMatches: [],
  defaultCanary: true,
  canaryTargetAlias: 'web-1',
  fullAccessOverride: false,
  expiresAt: null,
  phase: 'canary_running',
  ...(progress ? { progress } : {}),
  outcome: null,
  after: null,
})

function show(entry: SshExecEntry): void {
  useThreadsStore.setState({
    replicas: { [SESSION]: { state: { order: [entry.id], byId: { [entry.id]: entry } } } },
  } as never)
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
})

afterEach(() => {
  cleanup()
  useThreadsStore.setState({ replicas: {} })
})

describe('The SSH trial run card', () => {
  it('names the server that runs, not the default one (#9766)', () => {
    show(entryOf())
    render(
      <TooltipProvider>
        <SshExecCard sessionId={SESSION} entryId="exec-1" agentName="Agent" />
      </TooltipProvider>,
    )
    expect(screen.getByText(/web-1/)).toBeTruthy()

    act(() => show(entryOf({ completed: 0, total: 2, currentAlias: 'web-2' })))
    expect(screen.getByText(/web-2/)).toBeTruthy()
    expect(screen.queryByText(/web-1/)).toBeNull()
  })
})
