// Project only the numeric readings the composer shows. Stored objects can have extra fields.
import { effectiveContextWindow } from '@shared/context'
import { displaySpeed, generationSpeed, SPEED_BASIS, SPEED_RECENT } from '@shared/output-speed'
import type { SessionView } from '@shared/thread'

type Readings = Pick<SessionView, 'usage' | 'speed' | 'lastRequest'>

function count(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function speedReading(speed: Readings['speed']) {
  if (!speed?.last || !speed.turn) return null
  const { last, turn, firstToken } = speed
  if (
    count(last.tokens) === null ||
    count(last.ms) === null ||
    !Number.isSafeInteger(turn.requests) ||
    turn.requests < 0 ||
    (turn.requests > 0 && (count(turn.tokens) === null || count(turn.ms) === null))
  ) {
    return null
  }
  const shown = displaySpeed(speed)
  const firstTokenMs = count(last.firstTokenMs)
  // Older streamed readings timed only generation. Give generationSpeed the whole request
  // so it subtracts the wait just once. The headline still follows the composer's displaySpeed.
  const ms = last.ms + (speed.basis === SPEED_BASIS || last.approx ? 0 : (firstTokenMs ?? 0))
  if (count(ms) === null || count(shown.rate) === null) return null
  const generationRate = generationSpeed({
    tokens: last.tokens,
    ms,
    approx: last.approx,
    firstTokenMs,
    streamedTokens: count(last.streamedTokens) ?? undefined,
  })
  const recent = Array.isArray(speed.recent) ? speed.recent.slice(-SPEED_RECENT) : []
  return {
    rate: shown.rate,
    approx: shown.approx === true,
    scope: shown.scope,
    requests: shown.requests,
    tokens: shown.scope === 'turn' ? turn.tokens : last.tokens,
    recent: recent.flatMap((item) => {
      const rate = count(item?.rate)
      return rate === null ? [] : [{ rate, tokens: count(item.tokens) }]
    }),
    last: { tokens: last.tokens, ms, firstTokenMs, generationRate: count(generationRate) },
    firstToken:
      firstToken &&
      count(firstToken.ms) !== null &&
      Number.isSafeInteger(firstToken.requests) &&
      firstToken.requests > 0
        ? { ms: firstToken.ms, requests: firstToken.requests }
        : null,
  }
}

export function pluginUsage(session: Readings | undefined) {
  const { usage, speed, lastRequest } = session ?? {}
  const tokens = usage?.tokens
  const used = usage?.pending ? null : count(usage?.used)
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
    speed: speedReading(speed),
  }
}
