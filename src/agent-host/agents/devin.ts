import type { AgentDefinition } from '../catalog'

export const DEVIN: AgentDefinition = {
  id: 'devin',
  modelApi: { unsupported: 'approved-partners' },
  name: 'Devin',
  registryId: 'devin',
  launch: { kind: 'binary', command: 'devin', args: ['acp'] },
  install: {
    hint: 'detect.hint.archive',
    url: 'https://docs.devin.ai/cli',
  },
  installs: {
    archive: {},
  },
  // Offered before `devin acp` ever ran, since a missing sign-in is found without starting it.
  terminalLogins: [
    {
      id: 'devin-login',
      name: 'agent.signIn.terminal',
      description: 'devin.auth.loginDescription',
      args: ['auth', 'login'],
    },
  ],
}
