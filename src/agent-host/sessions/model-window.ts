// The context window of the model a session goes to. A size belongs to one model, so what is known of
// the one before never stays for the next.

import type { AgentId } from '@shared/agents'
import type { SessionProviderView, SessionView } from '@shared/thread'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'

type Deps = Pick<SessionManagerDeps, 'agentProviders'>

/** What Kettu knows of the window of a provider's model; null without one, or when nobody says. */
export function providerWindow(
  deps: Deps,
  agentId: AgentId,
  provider: SessionProviderView | null | undefined,
): number | null {
  return (provider && deps.agentProviders?.contextWindowOf?.(agentId, provider)) ?? null
}

/** The context of a session whose model just changed: its size is the new model's, or 0. */
export function contextAfterSwitch(
  deps: Deps,
  live: Live,
): Pick<SessionView, 'context'> & Partial<Pick<SessionView, 'usage'>> {
  const context = { key: '', breakdown: null, loading: false, error: null }
  const previous = live.thread.session.usage
  if (!previous) return { context }
  const usage = { ...previous }
  delete usage.autoCompactWindow
  usage.size = providerWindow(deps, live.record.agentId, live.record.provider) ?? 0
  return { context, usage }
}
