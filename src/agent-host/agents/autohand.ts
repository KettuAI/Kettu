import type { AgentDefinition } from '../catalog'

export const AUTOHAND: AgentDefinition = {
  id: 'autohand',
  modelApi: { unsupported: 'test-switch-only' },
  limitsReason: 'not-yet-supported',
  name: 'Autohand Code',
  registryId: 'autohand',
  launch: { kind: 'binary', command: 'autohand', args: ['--acp'] },
  requiresNode: '>=22',
  install: {
    hint: 'detect.hint.archive',
    url: 'https://autohand.ai/cli/',
    guide: 'https://github.com/autohandai/code-cli#installation',
  },
  // The official install script scans PATH and overwrites any `agent` binary, so only the
  // Registry archive, Homebrew and npm routes are offered.
  installs: {
    archive: {},
    brew: 'autohandai/code/autohand-code',
    npm: 'autohand-cli',
  },
}
