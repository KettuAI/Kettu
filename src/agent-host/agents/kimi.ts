import { parsePlainVersion } from '../agent-updates'
import type { AgentDefinition } from '../catalog'

export const KIMI: AgentDefinition = {
  id: 'kimi',
  name: 'Kimi Code',
  registryId: 'kimi-code',
  launch: {
    kind: 'package',
    package: '@moonshot-ai/kimi-code',
    command: 'kimi',
    args: ['acp'],
    // Its install script's folder, which it adds to PATH in the shell profiles only.
    installedAt: ['.kimi-code/bin/kimi'],
  },
  protocol: 'acp-providers',
  requiresNode: '>=22.19.0',
  install: {
    hint: 'detect.hint.kimi',
    url: 'https://github.com/MoonshotAI/kimi-code',
    guide: 'https://moonshotai.github.io/kimi-code/en/guides/getting-started',
  },
  // Its install script, read on 2026-12-24, puts a native build into `bin` of KIMI_INSTALL_DIR or
  // ~/.kimi-code, and notes in `region` which of its two addresses it came from. A first install
  // takes npm; the script updates the copies it installed.
  installs: {
    scriptHome: ['.kimi-code', 'bin'],
    scriptFolderVariables: ['KIMI_INSTALL_DIR', 'KIMI_CODE_HOME'],
    scriptRegions: {
      variable: 'KIMI_CODE_HOME',
      home: ['.kimi-code'],
      file: 'region',
      scripts: {
        global: {
          script: 'https://code.kimi.ai/kimi-code/install.sh',
          scriptWin: 'https://code.kimi.ai/kimi-code/install.ps1',
        },
        'mainland-cn': {
          script: 'https://code.kimi.com/kimi-code/install.sh',
          scriptWin: 'https://code.kimi.com/kimi-code/install.ps1',
        },
      },
    },
    versionCheck: {
      urls: () => [
        'https://code.kimi.ai/kimi-code/latest',
        'https://code.kimi.com/kimi-code/latest',
      ],
      parse: parsePlainVersion,
    },
    npm: '@moonshot-ai/kimi-code',
  },
}
