// What a Bot asks its owner before it hands on work from outside that may only read.

/** The Bot the job would go to, and all of what it would be given. */
export interface BotHandoffAsk {
  botId: string
  name: string
  handle: string
  text: string
}

export function isBotHandoffAsk(value: unknown): value is BotHandoffAsk {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  return [o.botId, o.name, o.handle, o.text].every((item) => typeof item === 'string')
}
