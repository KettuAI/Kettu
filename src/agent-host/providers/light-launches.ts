// Runs a hidden lightweight task on the model provider its agent is set to, and on another model
// of that provider when the small one is refused.

import type { ModelProvider } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { AgentRequestError } from '../connection'
import { modelRefusal, type RefusedLightModels } from '../light-refusals'
import type { ModelPick } from '../outline-titles'
import type { SessionProviderLaunchSpec } from './adapters'

export interface LightLaunchParams {
  agentId: AgentId
  model: ModelPick
  preferredProvider?: { providerId: string; model?: string | null } | null
  /** True when the agent is known to lack native/official sign-in (e.g. account.kind === 'none'). */
  missingOfficialSignIn?: boolean
}

interface LaunchedModel {
  providerId: string
  owner: string
  model: string
}

const launched = new WeakMap<SessionProviderLaunchSpec, LaunchedModel>()

type ProviderState = Pick<ModelProvider, 'id' | 'updatedAt' | 'modelsCheckedAt'>

/** The provider as it is now: a new key or address, or asking for its models, makes another. */
export function providerOwner({ id, updatedAt, modelsCheckedAt }: ProviderState): string {
  return JSON.stringify([id, updatedAt, modelsCheckedAt])
}

/** Notes which model a launch was made for, which the launch says differently for each harness. */
export function noteLightLaunch(
  launch: SessionProviderLaunchSpec,
  provider: ProviderState,
  model: string,
): SessionProviderLaunchSpec {
  launched.set(launch, { providerId: provider.id, owner: providerOwner(provider), model })
  return launch
}

export interface LightLaunchHost {
  readonly refused: RefusedLightModels
  prepare(params: LightLaunchParams): Promise<SessionProviderLaunchSpec | undefined>
  log(message: string): void
}

/**
 * Runs `execute` for a hidden lightweight task with the agent's bound provider launch spec.
 * Always releases any acquired protocol-bridge lease, and if the agent initially ran without a
 * provider because its sign-in state was still unknown on cold start and then failed with
 * `auth_required`, retries once using a configured provider binding. A small model the provider
 * refuses gives way to the session's or the binding's main one, once.
 */
export async function runLightLaunch<T>(
  host: LightLaunchHost,
  params: LightLaunchParams,
  execute: (providerLaunch: SessionProviderLaunchSpec | undefined) => Promise<T>,
): Promise<T> {
  const first = await host.prepare(params)
  if (first) return runOn(host, params, first, execute)
  try {
    return await execute(undefined)
  } catch (error) {
    if (
      params.missingOfficialSignIn ||
      !(error instanceof AgentRequestError && error.kind === 'auth_required')
    ) {
      throw error
    }
    const signedOut = { ...params, missingOfficialSignIn: true }
    const fallback = await host.prepare(signedOut)
    if (!fallback) throw error
    return runOn(host, signedOut, fallback, execute)
  }
}

async function runOn<T>(
  host: LightLaunchHost,
  params: LightLaunchParams,
  launch: SessionProviderLaunchSpec,
  execute: (providerLaunch: SessionProviderLaunchSpec | undefined) => Promise<T>,
): Promise<T> {
  const asked = launched.get(launch)
  const refused = asked && params.model.small ? host.refused.of(params.agentId, asked.owner) : null
  /** The launch on the model that is not the small one; null when there is no other. */
  const larger = async (): Promise<SessionProviderLaunchSpec | null> => {
    const other = await host.prepare({ ...params, model: { ...params.model, small: false } })
    const to = other && launched.get(other)
    if (other && to && to.providerId === asked?.providerId && to.model !== asked.model) return other
    other?.bridgeLease?.release()
    return null
  }
  const run = async (on: SessionProviderLaunchSpec): Promise<T> => {
    try {
      return await execute(on)
    } finally {
      on.bridgeLease?.release()
    }
  }
  if (!asked || !refused) return run(launch)
  if (refused.has(asked.model)) {
    const other = await larger().catch(() => null)
    if (!other) return run(launch)
    launch.bridgeLease?.release()
    return run(other)
  }
  try {
    return await run(launch)
  } catch (error) {
    const reason = modelRefusal(error)
    if (reason === null) throw error
    const other = await larger().catch(() => null)
    if (!other) throw error
    refused.add(asked.model)
    host.log(
      `The lightweight model "${asked.model}" was refused (${reason}); asking "${launched.get(other)?.model}" instead`,
    )
    return run(other)
  }
}
