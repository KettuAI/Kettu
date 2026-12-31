import type { MapperContext, MapperOutput } from '../session-updates'
import type { ResolvedContextWindow } from './compact-window'

/** A null total explicitly clears an earlier SDK estimate, even on a resumed session. */
export function usageOutput(
  ctx: MapperContext,
  total: number | null,
  window: ResolvedContextWindow | null,
): MapperOutput {
  const previous = ctx.thread.session.usage
  const size = window?.size ?? previous?.size ?? 0
  const rawCompact =
    window !== null ? window.autoCompactWindow : (previous?.autoCompactWindow ?? null)
  const autoCompactWindow =
    rawCompact !== null && rawCompact > 0 && rawCompact < size ? rawCompact : undefined
  const cost =
    total === null
      ? null
      : Number.isFinite(total)
        ? { amount: total, currency: 'USD' }
        : (previous?.cost ?? null)
  const usage = {
    used: previous?.used ?? 0,
    size,
    ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
    cost,
    tokens: previous?.tokens ?? null,
    ...(previous?.cache ? { cache: previous.cache } : {}),
    ...(previous?.pending ? { pending: true as const } : {}),
  }
  return { patches: [{ op: 'session.update', changes: { usage } }], effects: [] }
}
