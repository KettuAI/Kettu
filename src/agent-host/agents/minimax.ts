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
    installedAt: ['.minimax-code/bin/mcode'],
  },
  protocol: 'acp-providers',
  requiresNode: '>=22.19.0',
  install: {
    hint: 'detect.hint.node',
    url: 'https://nodejs.org/en/download',
    guide: 'https://agent.minimax.io',
  },
  installs: { npm: '@minimax-ai/code' },
}
