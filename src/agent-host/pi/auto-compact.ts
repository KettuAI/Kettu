// Effective auto-compact context window helpers for Pi sessions (`settings.json` `reserveTokens`,
// per-model overrides, and the live `/autocompact` toggle).

import os from 'node:os'
import path from 'node:path'
import type { SessionUsage, ThreadState } from '@shared/thread'
import {
  readAutoCompactPolicy,
  resolveEffectiveAutoCompact,
  type AutoCompactPolicy,
} from '../auto-compact/effective-window'
import { t } from '../i18n'
import type { MapperOutput } from '../session-updates'
import { autoCompactWord } from './commands'
import { piAgentDir } from './session-files'
import type { PiModel, PiState } from './protocol'

export interface PiAutoCompactState {
  policy: AutoCompactPolicy | null
  model: string | null
  enabled: boolean
}

export function createPiAutoCompactState(): PiAutoCompactState {
  return { policy: null, model: null, enabled: true }
}

export function piModelKey(model: PiModel | null | undefined): string | null {
  return model ? `${model.provider}/${model.id}` : null
}

/** Syncs a session's active model key and pushes the updated auto-compact state to its mapper. */
export function syncPiAutoCompact(session: {
  model: PiModel | null
  autoCompact: PiAutoCompactState
  mapper: { setAutoCompact: (state: PiAutoCompactState) => void }
}): void {
  session.autoCompact.model = piModelKey(session.model)
  session.mapper.setAutoCompact(session.autoCompact)
}

/** Reads Pi's `settings.json` compaction policy from the configured agent directory. */
export async function loadPiAutoCompactPolicy(
  env: NodeJS.ProcessEnv,
  specEnv: Record<string, string> | undefined,
  platform: NodeJS.Platform,
): Promise<AutoCompactPolicy | null> {
  const own = { ...env, ...specEnv }
  const home =
    own[platform === 'win32' ? 'USERPROFILE' : 'HOME'] ||
    own.HOME ||
    own.USERPROFILE ||
    os.homedir()
  const dir = piAgentDir(own, home, platform)
  const p = platform === 'win32' ? path.win32 : path.posix
  return readAutoCompactPolicy('pi', p.join(dir, 'settings.json'))
}

/** Resolves Pi's effective auto-compact window for `size`, or undefined when unset/disabled. */
export function resolvePiAutoCompact(state: PiAutoCompactState, size: number): number | undefined {
  if (!state.enabled || !state.policy || size <= 0) return undefined
  return resolveEffectiveAutoCompact(state.policy, size, state.model) ?? undefined
}

/** Attaches `autoCompactWindow` onto a freshly constructed Pi `SessionUsage` object when narrowed. */
export function withPiAutoCompact(usage: SessionUsage, state: PiAutoCompactState): SessionUsage {
  const autoCompactWindow = resolvePiAutoCompact(state, usage.size)
  return autoCompactWindow !== undefined ? { ...usage, autoCompactWindow } : usage
}

/** Pending-measurement usage emitted right after compaction, preserving any active cap. */
export function pendingCompactionUsage(
  previous: SessionUsage,
  state: PiAutoCompactState,
): SessionUsage {
  return withPiAutoCompact(
    { used: 0, size: previous.size, cost: previous.cost, tokens: previous.tokens, pending: true },
    state,
  )
}

/** Handles Pi's `/autocompact [on|off]` slash command and returns the user-facing confirmation text. */
export async function runPiAutoCompactCommand(
  rpc: { request: <T>(payload: { type: string } & Record<string, unknown>) => Promise<T> },
  rest: string,
  state: PiAutoCompactState,
  sync: () => void,
  deliver: (fn: (ctx: { thread: ThreadState }) => MapperOutput) => void,
): Promise<string> {
  const current = await rpc.request<PiState>({ type: 'get_state' })
  const enabled = autoCompactWord(rest) ?? !current.autoCompactionEnabled
  await rpc.request({ type: 'set_auto_compaction', enabled })
  state.enabled = enabled
  sync()
  deliver((ctx) => piAutoCompactToggleOutput(ctx.thread, state))
  return t(enabled ? 'pi.autocompact.on' : 'pi.autocompact.off')
}

/** Produces a `session.update` patch when toggling `/autocompact` changes the displayed cap. */
export function piAutoCompactToggleOutput(
  thread: ThreadState,
  state: PiAutoCompactState,
): MapperOutput {
  const current = thread.session.usage
  if (!current || current.size <= 0) return { patches: [], effects: [] }
  const nextCompact = resolvePiAutoCompact(state, current.size)
  if (current.autoCompactWindow === nextCompact) return { patches: [], effects: [] }
  const nextUsage: SessionUsage = { ...current }
  if (nextCompact !== undefined) nextUsage.autoCompactWindow = nextCompact
  else delete nextUsage.autoCompactWindow
  return { patches: [{ op: 'session.update', changes: { usage: nextUsage } }], effects: [] }
}
