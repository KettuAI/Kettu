// Both sets go on the wire before negotiation selects an SDK client.
import { harnessOf, type AgentId } from '@shared/agents'
import { AGY_ELICITATION } from './agy-questions'
import { CODEBUDDY_CLIENT_META } from './codebuddy-tools'
import { CURSOR_PARAMETERIZED_MODEL_PICKER_META } from './cursor-config'
import { DROID_ELICITATION } from './droid-questions'
import { OMP_ELICITATION } from './omp-elicitation'
import { DELEGATED_SIGN_IN } from './sign-in'

const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  auth: { terminal: true },
  session: { notices: {}, compaction: {}, configOptions: { boolean: {} } },
  subagents: {},
  // Only pages a sign-in hands over: Kettu opens them on the client that asked for the sign-in.
  elicitation: { url: {} },
  // Kilo publishes its terminal sign-in command only to a client that advertises this, and Mistral
  // Vibe its sign-in whose page the client opens.
  _meta: { 'terminal-auth': true, [DELEGATED_SIGN_IN]: true },
}

const V2_CLIENT_CAPABILITIES = {
  auth: { terminal: {} },
  elicitation: { url: {} },
  session: { promptSuggestions: {} },
  _meta: { [DELEGATED_SIGN_IN]: true },
}

type Capabilities = Record<string, unknown>

function capabilitiesFor(
  base: typeof CLIENT_CAPABILITIES | typeof V2_CLIENT_CAPABILITIES,
): (agentId?: AgentId) => Capabilities {
  const profiles: Partial<Record<AgentId, Capabilities>> = {
    antigravity: { ...base, elicitation: AGY_ELICITATION },
    omp: { ...base, elicitation: OMP_ELICITATION },
    droid: { ...base, elicitation: DROID_ELICITATION },
    // Goose only reports usage to clients that take custom notifications.
    goose: { ...base, _meta: { ...base._meta, goose: { customNotifications: true } } },
    // Cursor gates separate reasoning and context options on this flag.
    cursor: { ...base, _meta: { ...base._meta, [CURSOR_PARAMETERIZED_MODEL_PICKER_META]: true } },
    codebuddy: { ...base, _meta: { ...base._meta, ...CODEBUDDY_CLIENT_META } },
  }
  return (agentId) => (agentId ? (profiles[harnessOf(agentId)] ?? base) : base)
}

export const v1ClientCapabilities = capabilitiesFor(CLIENT_CAPABILITIES)
export const v2ClientCapabilities = capabilitiesFor(V2_CLIENT_CAPABILITIES)
