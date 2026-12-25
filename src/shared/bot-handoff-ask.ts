// What is asked of the user before a job goes to another Bot: work from outside that may only read,
// and any job for a Bot whose account lies at another service.

import type { ExternalProvider } from './external-bots'

/** The Bot the job would go to, and all of what it would be given. */
export interface BotHandoffAsk {
  botId: string
  name: string
  handle: string
  text: string
  /** The job leaves for an account at this service; `always` when the user may allow it for good. */
  external?: { provider: ExternalProvider; always: boolean }
}

export function isBotHandoffAsk(value: unknown): value is BotHandoffAsk {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  return [o.botId, o.name, o.handle, o.text].every((item) => typeof item === 'string')
}
