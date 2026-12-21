// Hermes Agent (`hermes acp`) on a model API of the user's. Its ACP process only views a session:
// the requests go out from a gateway daemon that the first session of a home folder starts, detached,
// and that outlives the process. So the session runs on a home of its own, a mirror of the user's
// that links the install tree and the user's own content and leaves out the sign-in, the stored
// sessions and every control file of a gateway, which would make the process attach to the user's
// own daemon. Its `config.yaml` is a copy with the provider added and everything that routes
// requests or wakes a messaging bot taken out; the key stays in the environment, which the daemon
// inherits, and in no file. The launch names the daemon, so that the session stops it when it ends.
// A process of Hermes that starts under another home than its install was made for publishes the
// launchers of that install again with that home in them, so the run never lets it start that way.

import path from 'node:path'
import type { AcpProviderLaunch, AcpProviderLaunchInput, ProviderUserContext } from './acp-launch'
import {
  keyOf,
  loopbackBypass,
  requireUser,
  secretVariable,
  trimSlashes,
  unsupported,
} from './acp-launch-common'
import { layered } from './config-merge'
import { HERMES_HOME_FOLDER } from './hermes-gateway'
import { PRIVATE_DIR_TOKEN } from './private-run'

/** The name of the provider in the copy of `config.yaml`; the user's own providers are left out of it. */
const HERMES_PROVIDER = 'kettu'

/** How long its gateway daemon stays after the last client, in seconds; it is 600 by default. */
const HERMES_IDLE_EXIT_SECONDS = 20

const HERMES_TRANSPORTS = {
  chat: 'chat_completions',
  responses: 'codex_responses',
} as const

/** Effort levels Hermes accepts on OpenAI-compatible custom providers (`OPENAI_COMPAT_WIRE_EFFORTS`). */
const HERMES_EFFORT_LEVELS: readonly string[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

function hermesModelEfforts(raw: readonly string[] | undefined): string[] {
  if (!raw || raw.length === 0) return []
  const out: string[] = []
  for (const level of raw) {
    const normalized = level.trim().toLowerCase()
    if (HERMES_EFFORT_LEVELS.includes(normalized) && !out.includes(normalized)) {
      out.push(normalized)
    }
  }
  return out
}

/**
 * What of the user's folder the home links: the install tree, which lives inside the home, and the
 * user's own content. The sign-in, the stored sessions, `.env` and every file a gateway keeps its
 * state in are not here, so the process makes them fresh.
 */
const HERMES_LINKED: readonly string[] = [
  'hermes-agent',
  'installs',
  'tools',
  'skills',
  'memories',
  'SOUL.md',
  'plugins',
  'hooks',
]

/**
 * The settings of the user's `config.yaml` that the copy leaves out: where requests go, which
 * models take over when one fails, the accounts and keys a request could use, and the messaging
 * bots and listeners a gateway daemon would start from them, which would run a second time beside
 * the user's own.
 */
const HERMES_DROPPED: readonly string[] = [
  'model',
  'providers',
  'custom_providers',
  'fallback_model',
  'fallback_providers',
  'fallback',
  'smart_model_routing',
  'credential_pool_strategies',
  'auxiliary',
  'delegation',
  'moa',
  'model_overrides',
  'model_catalog',
  'openrouter',
  'bedrock',
  'vertex',
  'nous',
  'auth',
  'secrets',
  'vault',
  'gateway',
  'platforms',
  'slack',
  'discord',
  'whatsapp',
  'telegram',
  'mattermost',
  'matrix',
  'bot_mode',
  'bot_desktop',
  'multiplex_profiles',
  'profile_routes',
  'webapp',
  'dashboard',
  'hosted_rooms',
]

/**
 * Variables that pick a provider or a model over the settings, or another config file over the
 * home's own; Kettu's own reader of the file honours the last two.
 */
const HERMES_CLEARED: readonly string[] = [
  'HERMES_INFERENCE_PROVIDER',
  'HERMES_INFERENCE_MODEL',
  'HERMES_MODEL',
  'HERMES_TUI_PROVIDER',
  'HERMES_CONFIG',
  'HERMES_CONFIG_DIR',
]

/** The user's own folder: the instance's, else the one `HERMES_HOME` names, else `~/.hermes`. */
function hermesSource(user: ProviderUserContext): string {
  if (user.configDir) return user.configDir
  const named = user.env.HERMES_HOME?.trim()
  return named ? path.resolve(user.home, named) : path.join(user.home, '.hermes')
}

export function hermes(input: AcpProviderLaunchInput): AcpProviderLaunch {
  const user = requireUser(input)
  // Its Anthropic transport needs a package that Hermes installs into its own install tree on first
  // use, which a session never may, so an Anthropic endpoint reaches it through the bridge.
  if (input.protocol !== 'chat' && input.protocol !== 'responses') return unsupported(input)
  const variable = secretVariable()
  const models = [...new Set([input.model, ...input.modelIds])]
  const modelEntries = Object.fromEntries(
    models.map((id) => {
      const rawEfforts =
        input.modelEfforts && id in input.modelEfforts
          ? input.modelEfforts[id]
          : id === input.model
            ? input.efforts
            : undefined
      const efforts = hermesModelEfforts(rawEfforts)
      return [id, efforts.length > 0 ? { reasoning_efforts: efforts } : {}]
    }),
  )
  const provider: Record<string, unknown> = {
    // It adds `/chat/completions` or `/responses` to the base.
    base_url: trimSlashes(input.baseUrl),
    // The daemon reads the variable from its own environment, which it takes from the process.
    key_env: variable,
    transport: HERMES_TRANSPORTS[input.protocol],
    default_model: input.model,
    // A dict `models` catalog is per-model metadata in Hermes; pinning `discover_models: false`
    // prevents it from querying `GET .../models` and exposing unselected upstream models.
    discover_models: false,
    models: modelEntries,
    ...(Object.keys(input.headers).length > 0 ? { extra_headers: { ...input.headers } } : {}),
  }
  const home = `${PRIVATE_DIR_TOKEN}/${HERMES_HOME_FOLDER}`
  return {
    env: {
      ...Object.fromEntries(HERMES_CLEARED.map((name) => [name, ''])),
      HERMES_HOME: home,
      // Or its start-up, finding the home it runs in is not the one the install was made for, would
      // publish its launchers again with this folder in them, and the user's `hermes` command would
      // stop working once the folder is gone. It also keeps the run from installing anything into
      // the linked install tree or fetching plugins into the linked folder of the user's.
      HERMES_DISABLE_LAZY_INSTALLS: '1',
      [variable]: keyOf(input),
      // Its process and its daemon talk over the loopback address, which a system proxy must not take.
      ...loopbackBypass(input, true),
    },
    mirrors: [
      {
        source: hermesSource(user),
        at: HERMES_HOME_FOLDER,
        overlay: {
          'config.yaml': layered('yaml', (own) => ({
            ...Object.fromEntries(
              Object.entries(own).filter(([name]) => !HERMES_DROPPED.includes(name)),
            ),
            model: {
              default: input.model,
              provider: `custom:${HERMES_PROVIDER}`,
              ...(input.contextWindow ? { context_length: input.contextWindow } : {}),
            },
            providers: { [HERMES_PROVIDER]: provider },
            // The daemon of a session that ended without stopping it leaves by itself.
            gateway: { unmanaged_idle_exit_seconds: HERMES_IDLE_EXIT_SECONDS },
          })),
        },
        onlyIn: { '': HERMES_LINKED },
      },
    ],
    daemon: { kind: 'hermes-gateway', home: HERMES_HOME_FOLDER },
  }
}
