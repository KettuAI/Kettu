// Starts reading the environment agents run in, ahead of the host itself: a login shell can take
// longer than all of the host's own start.

import type { Diagnostics } from '../diagnostics'
import { EnvironmentService } from '../shell-env'
import type { HostOptions } from './options'

export function startEnvironment(
  options: HostOptions,
  diagnostics: Diagnostics,
): EnvironmentService {
  const env = new EnvironmentService({
    platform: options.platform,
    nodeRuntime: options.nodeRuntime,
    baseEnv: options.baseEnv,
    terminalShellPath: options.settings.terminalShellPath ?? null,
    onGitBashWarning: (warning) => diagnostics.log('warn', warning),
    // On a fresh Windows install, read registry PATH once so newly installed CLIs are visible.
    ...(!options.settings.initialSetupDone ? { readRegistryOnStart: true } : {}),
    ...(options.resolveEnv ? { resolve: options.resolveEnv } : {}),
    ...(options.probeNode ? { probe: options.probeNode } : {}),
  })
  // Whoever waits for it hears of a failure.
  env.ready().catch(() => {})
  return env
}
