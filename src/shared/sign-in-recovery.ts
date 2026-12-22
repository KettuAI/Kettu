// Pure recovery decision logic for agent sign-in surfaces (`SignIn`, `SignInNotice`, `SignInRow`)
// when an agent's cached credentials have been rejected with HTTP 401 (`auth_required`).

import type { AgentAuthMethod, AgentStatus } from '@shared/agent-host'

export type PostClearSignInAction =
  | { kind: 'authenticate'; method: AgentAuthMethod }
  | { kind: 'terminal'; command: string; method: AgentAuthMethod }
  | { kind: 'choose' }

export interface SignInRecoveryInput {
  status: Pick<AgentStatus, 'credentialExpired' | 'canClearCredentials'> | null | undefined
  methods: readonly AgentAuthMethod[]
  /** True when the UI runs on a remote client/device that cannot see the host's local browser. */
  remote: boolean
  /** True when the UI can launch an interactive sign-in terminal on the host. */
  canRunTerminal: boolean
  /** True for added agents that only authenticate with an API key (e.g. `codebuddy~work`). */
  keyOnly?: boolean
  /** True for provider-managed agents (e.g. Pi) that configure model providers rather than accounts. */
  modelProviders?: boolean
}

export interface SignInRecoveryState {
  /** Whether the agent is currently in a 401 credential-expired state. */
  credentialExpired: boolean
  /** Whether the explicit "clear local expired credentials and sign in again" action is allowed. */
  canClearCredentials: boolean
  /** What the UI should do immediately after clearing local expired credentials succeeds. */
  postClearAction: PostClearSignInAction
}

/** The methods that show a code to enter on any computer, which hosts of every version name so. */
const DEVICE_CODE_METHODS: ReadonlySet<string> = new Set([
  'chat-gpt-device-code', // Codex
  'grok-device-login', // Grok
  'device-pairing', // Droid
])

/**
 * An agent's sign-in methods in the order to offer them. A browser sign-in comes back to the
 * loopback address of the computer the agent runs on, so when that is another computer than the
 * one in use, the device code goes first. A local WSL distribution is a host of its own but the
 * same computer: Windows forwards localhost to it, so it keeps the agent's order.
 */
export function orderSignInMethods(
  methods: readonly AgentAuthMethod[],
  { remote, wsl }: { remote: boolean; wsl: boolean },
): readonly AgentAuthMethod[] {
  if (!remote || wsl) return methods
  const deviceCode = methods.filter((method) => DEVICE_CODE_METHODS.has(method.id))
  if (deviceCode.length === 0) return methods
  return [...deviceCode, ...methods.filter((method) => !DEVICE_CODE_METHODS.has(method.id))]
}

/** Whether `method` can be invoked directly on this client to trigger interactive re-login. */
function isRunnableAgentMethod(method: AgentAuthMethod, remote: boolean): boolean {
  return method.type === 'agent' && (!remote || method.delegated === true)
}

function isRunnableTerminalMethod(method: AgentAuthMethod, canRunTerminal: boolean): boolean {
  return method.type === 'terminal' && Boolean(method.command) && canRunTerminal
}

/**
 * Resolves 401 credential-expired presentation and explicit recovery actions for an agent.
 * Clearing local credentials is strictly gated on the expired state and host capability so normal
 * first-time sign-in flows never offer destructive credential deletion.
 */
export function resolveSignInRecovery(input: SignInRecoveryInput): SignInRecoveryState {
  const credentialExpired = !input.modelProviders && input.status?.credentialExpired === true
  const canClearCredentials =
    credentialExpired && !input.keyOnly && input.status?.canClearCredentials === true

  const runnableAgents = input.methods.filter((method) =>
    isRunnableAgentMethod(method, input.remote),
  )
  const runnableTerminals = input.methods.filter((method) =>
    isRunnableTerminalMethod(method, input.canRunTerminal),
  )

  let postClearAction: PostClearSignInAction = { kind: 'choose' }
  if (runnableAgents.length === 1 && runnableTerminals.length === 0) {
    postClearAction = { kind: 'authenticate', method: runnableAgents[0]! }
  } else if (runnableTerminals.length === 1 && runnableAgents.length === 0) {
    const method = runnableTerminals[0]!
    postClearAction = { kind: 'terminal', command: method.command!, method }
  }

  return {
    credentialExpired,
    canClearCredentials,
    postClearAction,
  }
}
