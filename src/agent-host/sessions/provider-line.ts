// The model provider a session runs on: which one goes along to another agent, and the thread's
// line where it changes.

import type { RetrySwitchAgentParams } from '@shared/agent-host'
import type { Patch, SessionProviderView, ThreadState } from '@shared/thread'
import { t } from '../i18n'
import type { AgentProviderManager } from '../providers/manager'
import type { SessionRecord } from '../storage'
import { agentEntryBefore } from '../artifacts/entries'

type Providers = Partial<Pick<AgentProviderManager, 'library' | 'resolveBoundProviderForModelSync'>>

export type SwitchTarget = 'agentId' | 'options' | 'provider'

/**
 * The provider a switch names, null for the agent's own sign-in. When it names none and no model
 * of the other agent either, the session's own goes along if that agent can use it; undefined
 * leaves it to the agent's default.
 */
export function carriedProvider(
  providers: Providers | undefined,
  record: Pick<SessionRecord, 'agentId' | 'provider'>,
  to: Pick<RetrySwitchAgentParams, SwitchTarget>,
  modelIds: ReadonlySet<string>,
): SessionProviderView | null | undefined {
  const { agentId, options = {}, provider } = to
  if (provider !== undefined || !record.provider || agentId === record.agentId) return provider
  if (Object.keys(options).some((id) => modelIds.has(id))) return undefined
  const { providerId, model } = record.provider
  const usable = providers?.resolveBoundProviderForModelSync?.(agentId, model, providerId)
  return usable?.providerId === providerId ? usable : undefined
}

export function providerName(
  providers: Providers | undefined,
  provider: SessionProviderView | null,
): string | null {
  if (!provider) return null
  const { providerId } = provider
  return providers?.library?.getProviderSync?.(providerId)?.name ?? providerId
}

/**
 * The line for a change to `provider`, called `name`; null is the agent's own sign-in, and `name`
 * the agent's. Changes without a message between them share one line, which names the last.
 */
export function providerLine(
  thread: ThreadState,
  id: string,
  provider: SessionProviderView | null,
  name: string,
): Patch {
  const title = provider
    ? t('notice.providerChanged.provider', { provider: name })
    : t('notice.providerChanged.own', { agent: name })
  const runsOn = { providerId: provider?.providerId ?? null }
  const lastId = thread.order.at(-1)
  const last = lastId === undefined ? undefined : thread.byId[lastId]
  if (last?.kind === 'notice' && last.runsOn) {
    return { op: 'entry.update', id: last.id, changes: { title, runsOn } }
  }
  const after = agentEntryBefore(thread)
  return {
    op: 'entry.add',
    entry: { kind: 'notice', id, severity: 'info', title, runsOn, after },
  }
}
