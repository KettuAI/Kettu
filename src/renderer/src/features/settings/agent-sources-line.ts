import type { HostProviderState } from '@renderer/stores/agent-providers'

/** The line of an agent on model providers alone when none of them can be named. */
export function sourcesLine(sources: Pick<HostProviderState, 'loaded' | 'error'>) {
  if (sources.loaded) return 'agents.modelProviders.noSourcesLine'
  return sources.error ? 'agents.modelProviders.readFailed.title' : 'agents.modelProviders.reading'
}
