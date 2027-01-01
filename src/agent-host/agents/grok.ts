import { CONFIG_VARIABLES } from '@shared/settings'
import { parsePlainVersion } from '../agent-updates'
import type { AgentDefinition } from '../catalog'

export const GROK: AgentDefinition = {
  id: 'grok',
  name: 'Grok',
  registryId: 'grok-build',
  reportsAccount: true,
  protocol: 'acp-providers',
  launch: {
    kind: 'package',
    package: '@xai-official/grok',
    command: 'grok',
    args: ['agent', 'stdio'],
    // Its install script's folder.
    installedAt: ['.grok/bin/grok'],
  },
  requiresNode: '>=20',
  install: {
    hint: 'detect.hint.node',
    url: 'https://nodejs.org/en/download',
    guide: 'https://docs.x.ai/build/overview',
  },
  // The official install script routes: Unix bash script (stable channel) on macOS/Linux and
  // unified PowerShell script on Windows. Each installs `grok` into `~/.grok/bin`.
  installs: {
    script: 'https://x.ai/cli/install.sh',
    scriptWin: 'https://x.ai/cli/unified/install.ps1',
    scriptBin: ['.grok', 'bin'],
    scriptHome: ['.grok'],
    // The same version endpoints the official installers probe: unified latest-windows on Windows
    // and stable on macOS/Linux.
    versionCheck: {
      urls: (platform) =>
        platform === 'win32'
          ? [
              'https://x.ai/cli/unified/latest-windows',
              'https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/latest-windows',
            ]
          : [
              'https://x.ai/cli/stable',
              'https://storage.googleapis.com/grok-build-public-artifacts/cli/stable',
            ],
      parse: parsePlainVersion,
    },
  },
  // GROK_HOME moves ~/.grok (auth.json, config.toml, sessions, and caches) per added agent.
  configVariable: CONFIG_VARIABLES.grok,
}
