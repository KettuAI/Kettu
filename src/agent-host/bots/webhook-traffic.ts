// How often each webhook is called: the limit a minute its owner set, the busiest minute of the last
// day for one without a limit, and how often its owner is told that calls are not worked on. Kept in
// memory only.

import type { BotWebhookBurst, BotWebhookCause } from '@shared/bot-webhook-answers'

const WINDOW_S = 60
/** This many calls within a minute are worth showing to an owner who set no limit. */
const BURST_CALLS = 60
const BURST_SHOWN_MS = 24 * 60 * 60_000
const TOLD_AGAIN_MS = 60 * 60_000

/** Why calls go undone that their owner must hear of; the rest is what they set themselves. */
const FAULTS = [
  'agent_unusable',
  'start_failed',
  'grant_gone',
  'host_outdated',
  'expired',
  'no_mode',
] as const

export function isWebhookFault(cause: BotWebhookCause): cause is (typeof FAULTS)[number] {
  return (FAULTS as readonly string[]).includes(cause)
}

interface Traffic {
  /** The calls of each second of the last minute, the oldest first. */
  seconds: { at: number; calls: number }[]
  busiest: { at: number; calls: number } | null
  told: Map<BotWebhookCause, number>
}

export class WebhookTraffic {
  private readonly hooks = new Map<string, Traffic>()

  /** Counts a call; false when it is one more than `limit` allows within a minute. */
  take(webhookId: string, limit: number | undefined, now: number): boolean {
    const traffic = this.of(webhookId)
    const second = Math.floor(now / 1000)
    traffic.seconds = traffic.seconds.filter(
      (item) => item.at > second - WINDOW_S && item.at <= second,
    )
    const calls = traffic.seconds.reduce((sum, item) => sum + item.calls, 0) + 1
    if (limit !== undefined && calls > limit) return false
    const last = traffic.seconds.at(-1)
    if (last?.at === second) last.calls++
    else traffic.seconds.push({ at: second, calls: 1 })
    const { busiest } = traffic
    if (
      calls >= BURST_CALLS &&
      (!busiest || calls >= busiest.calls || now - busiest.at > BURST_SHOWN_MS)
    ) {
      traffic.busiest = { at: now, calls }
    }
    return true
  }

  /** The busiest minutes to show for `hooks`, which a limit leaves nothing to say about. */
  bursts(
    hooks: readonly { id: string; callsPerMinute?: number }[],
    now: number,
  ): BotWebhookBurst[] {
    const out: BotWebhookBurst[] = []
    for (const hook of hooks) {
      const busiest = this.hooks.get(hook.id)?.busiest
      if (!busiest || hook.callsPerMinute !== undefined || now - busiest.at > BURST_SHOWN_MS) {
        continue
      }
      out.push({ webhookId: hook.id, ...busiest })
    }
    return out
  }

  /** Whether the owner is told now that calls are not worked on for `cause`. */
  tells(webhookId: string, cause: BotWebhookCause, now: number): boolean {
    const { told } = this.of(webhookId)
    if (now - (told.get(cause) ?? -Infinity) < TOLD_AGAIN_MS) return false
    told.set(cause, now)
    return true
  }

  forget(webhookId: string): void {
    this.hooks.delete(webhookId)
  }

  private of(webhookId: string): Traffic {
    let traffic = this.hooks.get(webhookId)
    if (!traffic) {
      traffic = { seconds: [], busiest: null, told: new Map() }
      this.hooks.set(webhookId, traffic)
    }
    return traffic
  }
}
