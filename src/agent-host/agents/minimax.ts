import type { AgentDefinition } from '../catalog'

export const MINIMAX: AgentDefinition = {
  id: 'minimax',
  name: 'MiniMax Code',
  registryId: 'minimax-code',
  launch: {
    kind: 'package',
    package: '@minimax-ai/code-acp',
    command: 'mcode',
    args: ['acp'],
    // Its official install script puts `mcode` in ~/.minimax-code/bin on macOS and Linux.
    installedAt: ['.minimax-code/bin/mcode'],
  },
  protocol: 'acp-providers',
  requiresNode: '>=22.19.0',
  install: {
    hint: 'detect.hint.node',
    url: 'https://nodejs.org/en/download',
    guide: 'https://agent.minimax.io',
  },
  // The official Unix install script (which manages its own compatible Node.js when needed) and
  // global npm; the Windows PowerShell script writes a dynamic batch launcher that cannot unwrap
  // without cmd.exe, so Windows uses Kettu's copy or npm.
  installs: {
    script: 'https://filecdn.minimax.chat/public/install.sh',
    scriptBin: ['.minimax-code', 'bin'],
    scriptHome: ['.minimax-code', 'bin'],
    scriptFolderVariables: ['MCODE_INSTALL_DIR'],
    npm: '@minimax-ai/code',
  },
}
