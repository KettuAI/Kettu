// Project only the numeric readings the composer shows. Stored objects can have extra fields.
import { effectiveContextWindow } from '@shared/context'
import { displaySpeed, generationSpeed, SPEED_BASIS, SPEED_RECENT } from '@shared/output-speed'
import type { SessionView } from '@shared/thread'

type Readings = Pick<SessionView, 'usage' | 'speed' | 'lastRequest'>

function count(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export function pluginUsage(session: Readings | undefined) {
  const { usage, speed, lastRequest } = session ?? {}
  const tokens = usage?.tokens
  const used = usage?.pending ? null : count(usage?.used)
  const shown = speed && displaySpeed(speed)
  const last = speed?.last
  return {
    context: used === null ? null : { used, size: effectiveContextWindow(usage) || null },
    tokens: tokens
      ? {
          total: count(tokens.total),
          input: count(tokens.input),
          output: count(tokens.output),
          cacheRead: count(tokens.cacheRead),
          cacheWrite: count(tokens.cacheWrite),
        }
      : null,
    lastRequest: lastRequest
      ? {
          input: count(lastRequest.input),
          output: count(lastRequest.output),
          cacheRead: count(lastRequest.cacheRead),
          cacheWrite: count(lastRequest.cacheWrite),
        }
      : null,
    speed:
      speed && shown && last && Number.isFinite(shown.rate)
        ? {
            rate: shown.rate,
            approx: shown.approx,
            scope: shown.scope,
            requests: shown.requests,
            tokens: shown.scope === 'turn' ? speed.turn.tokens : last.tokens,
            recent: speed.recent.slice(-SPEED_RECENT).map((item) => ({
              rate: item.rate,
              tokens: count(item.tokens),
            })),
            last: {
              tokens: last.tokens,
              ms:
                last.ms +
                (speed.basis === SPEED_BASIS || last.approx ? 0 : (last.firstTokenMs ?? 0)),
              firstTokenMs: count(last.firstTokenMs),
              generationRate: generationSpeed(last),
            },
            firstToken: speed.firstToken
              ? { ms: speed.firstToken.ms, requests: speed.firstToken.requests }
              : null,
          }
        : null,
  }
}
