import type { Patch, PromptCache, SessionUsage } from '@shared/thread'
import type { LastRequest } from '@shared/model-requests'
import type { ResolvedContextWindow } from './compact-window'
import type { ApiUsage } from './sdk'

/** The tokens a request read: its input with what it read from and wrote to the cache. */
export function contextTokens(usage: {
  input_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
}): number {
  return (
    (usage.input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  )
}

export function effectiveAutoCompact(
  window: ResolvedContextWindow | null,
  previous: { autoCompactWindow?: number } | null | undefined,
  size: number,
): number | undefined {
  const candidate =
    window !== null ? window.autoCompactWindow : (previous?.autoCompactWindow ?? null)
  return candidate !== null && candidate > 0 && candidate < size ? candidate : undefined
}

export interface StreamingUsageMeta {
  stopReason?: string | null
  streaming?: boolean
}

/**
 * Whether a streaming usage payload matches Claude Code's initial character-length placeholder
 * (non-zero `input_tokens` with zero cache and output counters and no `stop_reason` yet) rather
 * than confirmed token accounting.
 */
export function isStreamingPlaceholderUsage(
  usage: ApiUsage,
  context: {
    size: number
    previousUsed: number
    stopReason?: string | null
    fromAssistant?: boolean
    streaming?: boolean
  },
): boolean {
  const input = usage.input_tokens ?? 0
  if (input <= 0) return false
  if ((usage.cache_read_input_tokens ?? 0) > 0) return false
  if ((usage.cache_creation_input_tokens ?? 0) > 0) return false
  if ((usage.output_tokens ?? 0) > 0) return false
  if (context.stopReason) return false
  if (context.size > 0 && input >= context.size) return true
  if (context.fromAssistant) {
    if (context.previousUsed > 0 && input !== context.previousUsed) return true
    if (context.streaming && context.previousUsed === 0) return true
    return false
  }
  return context.previousUsed > 0 && input > context.previousUsed * 2
}

/** Updates `lastRequest`'s input breakdown from an assistant response, ignoring streaming placeholders. */
export function assistantLastRequestPatch(
  last: LastRequest | null | undefined,
  previous: SessionUsage | null | undefined,
  usage: ApiUsage,
  window: ResolvedContextWindow | null = null,
  meta?: StreamingUsageMeta,
): Patch | null {
  const size = window?.size ?? previous?.size ?? 0
  if (
    !last ||
    contextTokens(usage) === 0 ||
    isStreamingPlaceholderUsage(usage, {
      size: effectiveAutoCompact(window, previous, size) ?? size,
      previousUsed: previous?.used ?? 0,
      fromAssistant: true,
      ...meta,
    })
  ) {
    return null
  }
  const input = usage.input_tokens ?? null
  const cacheRead = usage.cache_read_input_tokens ?? null
  const cacheWrite = usage.cache_creation_input_tokens ?? null
  if (last.input === input && last.cacheRead === cacheRead && last.cacheWrite === cacheWrite) {
    return null
  }
  return {
    op: 'session.update',
    changes: { lastRequest: { ...last, input, cacheRead, cacheWrite } },
  }
}

/** Updates `session.usage` from an assistant response, filtering out initial streaming placeholders. */
export function assistantContextUsedPatch(
  previous: SessionUsage | null | undefined,
  usage: ApiUsage,
  window: ResolvedContextWindow | null = null,
  cache: PromptCache | undefined = previous?.cache,
  meta?: StreamingUsageMeta,
): Patch | null {
  const size = window?.size ?? previous?.size ?? 0
  const autoCompactWindow = effectiveAutoCompact(window, previous, size)
  if (
    isStreamingPlaceholderUsage(usage, {
      size: autoCompactWindow ?? size,
      previousUsed: previous?.used ?? 0,
      fromAssistant: true,
      ...meta,
    })
  ) {
    return null
  }
  const counted = contextTokens(usage)
  // A provider that counts no request tokens sends zeros; that is no count, not an empty context.
  if (counted === 0 && ((previous?.used ?? 0) > 0 || previous?.pending)) return null
  const used = counted + (usage.output_tokens ?? 0)
  if (
    previous?.used === used &&
    previous.size === size &&
    previous.autoCompactWindow === autoCompactWindow &&
    previous.cache === cache
  ) {
    return null
  }
  return {
    op: 'session.update',
    changes: {
      usage: {
        used,
        size,
        ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
        cost: previous?.cost ?? null,
        tokens: previous?.tokens ?? null,
        ...(cache ? { cache } : {}),
      },
    },
  }
}
