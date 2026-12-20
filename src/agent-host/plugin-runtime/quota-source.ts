// Agent Host dispatcher and plugin API helpers for Tier 2 `quotaSource` plugins:
// - Activates the plugin script on demand via `quotaSource:<id>`, calls `quota.read` with a hard
//   wall-clock deadline (10,000 ms), validates the v1 payload via `parseExternalQuotaResponse`,
//   and redacts errors so a misbehaving plugin never blocks native limits or crashes the host.
// - Registers `quota.invalidate` (throttled to 5 s per plugin) so a `quotaSource` plugin can
//   signal the host to re-read after settings or gateway changes.

import {
  EXTERNAL_QUOTA_LIMITS,
  PLUGIN_QUOTA_EVENTS,
  parseExternalQuotaResponse,
  pluginQuotaSourceKey,
  quotaSourceTrigger,
  type ExternalQuotaCard,
  type ExternalQuotaSourceState,
  type PluginQuotaSourceDecl,
} from '@shared/external-quotas'
import { PluginRequestError, type PluginDeadline, type PluginHookReply } from '@shared/plugin-host'
import type { PluginApiCall } from './call'

/** Live installed `quotaSource` plugin metadata exposed by `PluginsService`. */
export interface InstalledQuotaSource {
  pluginId: string
  decl: PluginQuotaSourceDecl
  title: string
  description: string | null
  state: ExternalQuotaSourceState
  minRefreshSeconds: number
}

/** Minimal plugin host client interface required by `PluginQuotaSourceDispatcher`. */
export interface QuotaSourcePluginClient {
  activate(pluginId: string, trigger: string): Promise<void>
  hookReply(
    pluginId: string,
    name: string,
    payload: unknown,
    deadline?: PluginDeadline,
  ): Promise<PluginHookReply>
}

export interface PluginQuotaSourceDispatcherDeps {
  client: QuotaSourcePluginClient
  quotaSourceOf(pluginId: string): InstalledQuotaSource | null
  log(level: 'info' | 'warn', message: string): void
  redact?: (text: string) => string
  now?: () => number
  readDeadlineMs?: number
}

export type PluginQuotaReadResult =
  | {
      ok: true
      cards: ExternalQuotaCard[]
      nextRefreshSeconds?: number
      readAt: number
    }
  | {
      ok: false
      code: 'not_found' | 'disabled' | 'needs_setup' | 'timeout' | 'invalid_response' | 'failed'
      error: string
    }

class QuotaReadTimeoutError extends Error {
  constructor(ms: number) {
    super(`quota.read timed out after ${ms} ms`)
    this.name = 'QuotaReadTimeoutError'
  }
}

function sanitizeErrorText(text: string, redact?: (raw: string) => string): string {
  const cleaned = text
    .replace(/^Error:\s*/, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
  const redacted = redact ? redact(cleaned) : cleaned
  return redacted.slice(0, EXTERNAL_QUOTA_LIMITS.maxErrorChars) || 'External quota read failed.'
}

export class PluginQuotaSourceDispatcher {
  private readonly deadlineMs: number
  private readonly now: () => number

  constructor(private readonly deps: PluginQuotaSourceDispatcherDeps) {
    this.deadlineMs = deps.readDeadlineMs ?? EXTERNAL_QUOTA_LIMITS.readDeadlineMs
    this.now = deps.now ?? (() => Date.now())
  }

  /** Reads normalized external quota cards from an installed `quotaSource` plugin. */
  async read(
    pluginId: string,
    reason: 'open' | 'manual' | 'poll' | 'invalidate',
    force: boolean,
  ): Promise<PluginQuotaReadResult> {
    const installed = this.deps.quotaSourceOf(pluginId)
    if (!installed) {
      return { ok: false, code: 'not_found', error: 'Quota source plugin is not installed.' }
    }
    if (installed.state === 'disabled') {
      return { ok: false, code: 'disabled', error: 'Quota source plugin is disabled.' }
    }
    if (installed.state === 'needs_setup') {
      return { ok: false, code: 'needs_setup', error: 'Quota source plugin requires setup.' }
    }
    if (installed.state === 'error') {
      return { ok: false, code: 'failed', error: 'Quota source plugin stopped after errors.' }
    }

    const now = this.now()
    const sourceKey = pluginQuotaSourceKey(pluginId, installed.decl.id)

    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const work = (async () => {
        await this.deps.client.activate(pluginId, quotaSourceTrigger(installed.decl.id))
        return await this.deps.client.hookReply(
          pluginId,
          PLUGIN_QUOTA_EVENTS.read,
          { reason, force, now },
          'call',
        )
      })()

      const reply = await Promise.race<PluginHookReply>([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new QuotaReadTimeoutError(this.deadlineMs)),
            this.deadlineMs,
          )
        }),
      ])

      if (reply.answers.length === 0) {
        const msg =
          reply.errors[0] !== undefined
            ? sanitizeErrorText(reply.errors[0], this.deps.redact)
            : `Plugin did not handle "${PLUGIN_QUOTA_EVENTS.read}"`
        return { ok: false, code: 'failed', error: msg }
      }

      const parsed = parseExternalQuotaResponse(reply.answers[0], {
        sourceKey,
        sourceKind: 'plugin',
        sourceTitle: installed.title,
        now,
        redactError: this.deps.redact,
      })

      if (!parsed.ok) {
        this.deps.log('warn', `Invalid quota.read response from ${pluginId}: ${parsed.error}`)
        return {
          ok: false,
          code: 'invalid_response',
          error: sanitizeErrorText(parsed.error, this.deps.redact),
        }
      }

      return {
        ok: true,
        cards: parsed.value.cards,
        ...(parsed.value.nextRefreshSeconds !== undefined
          ? { nextRefreshSeconds: parsed.value.nextRefreshSeconds }
          : {}),
        readAt: now,
      }
    } catch (error) {
      if (error instanceof QuotaReadTimeoutError) {
        this.deps.log('warn', `quota.read timed out for ${pluginId} after ${this.deadlineMs}ms`)
        return { ok: false, code: 'timeout', error: error.message }
      }
      if (error instanceof PluginRequestError && error.code === 'timeout') {
        return {
          ok: false,
          code: 'timeout',
          error: sanitizeErrorText(error.message, this.deps.redact),
        }
      }
      const message = error instanceof Error ? error.message : String(error)
      this.deps.log(
        'warn',
        `quota.read failed for ${pluginId}: ${sanitizeErrorText(message, this.deps.redact)}`,
      )
      return { ok: false, code: 'failed', error: sanitizeErrorText(message, this.deps.redact) }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

export interface PluginQuotaInvalidateDeps {
  /** Returns true when `pluginId` declares a `quotaSource`. */
  hasQuotaSource(pluginId: string): boolean
  /** Triggered when a throttled invalidate call is accepted. */
  onInvalidate(pluginId: string): void
  now?: () => number
  throttleMs?: number
}

/**
 * Registers the `quota.invalidate` plugin API call for `quotaSource` plugins, throttled per
 * plugin to at most once every 5 seconds so rapid plugin events cannot flood host refreshes.
 */
export function quotaCalls(deps?: PluginQuotaInvalidateDeps): Record<string, PluginApiCall> {
  const lastAccepted = new Map<string, number>()
  const now = deps?.now ?? (() => Date.now())
  const throttleMs = deps?.throttleMs ?? EXTERNAL_QUOTA_LIMITS.invalidateThrottleMs

  return {
    'quota.invalidate': {
      permission: null,
      run: ({ pluginId }): { accepted: boolean } => {
        if (!deps) {
          throw new Error('quota.invalidate is unavailable in this host')
        }
        if (!deps.hasQuotaSource(pluginId)) {
          throw new Error('quota.invalidate requires a declared quotaSource in plugin.json')
        }
        const t = now()
        const prev = lastAccepted.get(pluginId)
        if (prev !== undefined && t - prev < throttleMs) {
          return { accepted: false }
        }
        lastAccepted.set(pluginId, t)
        deps.onInvalidate(pluginId)
        return { accepted: true }
      },
    },
  }
}
